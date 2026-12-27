# Agents in Clagentic: Console

Agents are first-class users of Clagentic: Console. A script, a CI job or an AI agent running inside a console session can use these shell verbs, with no browser and no API token:

- `clagentic-console open-session` opens a new session and runs its first prompt.
- `clagentic-console send-input` sends input to an existing session, and resumes it if its runtime was reaped.
- `clagentic-console end-session` stands one live session down by id, even one blocked on a permission prompt. The history is kept and the session resumes by id.
- `clagentic-console answer-prompt` answers one pending prompt of a live session by request id, the way a person answers it in the browser, and records who answered.
- `clagentic-console list-sessions` lists the console's live and idle sessions, plus reaped agent sessions that were not stood down with `end-session` (`--state any` for every session) with their state and any prompts they are waiting on.
- `clagentic-console list-outbound` lists what one session sent out with `send-input`, `open-session` and `schedule-input create`: the target, the prompt, the time and the initiator. It only reads.
- `clagentic-console schedule-input` schedules text to be sent into a session later, once or on a repeat that always has an end. A person does the same from the clock button in the browser.
- `clagentic-console settings` reads and changes server-wide settings by key (`get`, `set`, `list`), starting with the prompt expiry, and prints JSON.

This guide is the canonical reference for these verbs. [architecture.md](./architecture.md) describes how they are built; where the two ever differ, fix the difference in the same change. Writers who cannot run the CLI can use the file drop, covered in [EXTERNAL-TRIGGERS.md](./EXTERNAL-TRIGGERS.md) and not repeated here.

Every verb talks to the running daemon over its Unix socket (`~/.clagentic/console/daemon.sock`, mode 0700), so the caller must be the daemon's own OS user and the daemon must be running. Each verb prints its result as JSON on stdout. Without a running daemon the result is `{ "ok": false, "result": "error", "reason": "no running daemon" }`. When the daemon may be running but the caller is not permitted to connect to its socket (the connect fails with EPERM or EACCES, for example from a sandboxed shell), the `reason` instead begins `daemon socket connect denied (<errno>)`; nothing is cleared or restarted.

Every verb, and each `schedule-input` subcommand, answers `-h` and `--help` with its usage on stdout and exit 0. The exact call shape of each verb is on one page, [AGENT-CALL-SHAPES.md](./AGENT-CALL-SHAPES.md): each is one literal command, so an agent never needs a pipe, a filter or a shell variable to use them.

Examples use the generic project `my-project` and the generic agents `reviewer` and `builder`.

## Contents

- [Call shapes](./AGENT-CALL-SHAPES.md): every agent verb as one literal command
- [Addressing a session](#addressing-a-session)
- [open-session](#open-session)
- [send-input](#send-input)
- [end-session](#end-session)
- [answer-prompt](#answer-prompt)
- [list-sessions](#list-sessions)
- [list-outbound](#list-outbound)
- [Scheduled input](#scheduled-input)
- [settings](#settings)
- [Delivery semantics](#delivery-semantics)
- [Results and exit codes](#results-and-exit-codes)
- [The sender record](#the-sender-record)
- [Named-agent sessions and tools](#named-agent-sessions-and-tools)
- [External triggers (file drop)](#external-triggers-file-drop)
- [Suggested allow rules](#suggested-allow-rules)
- [Cloud provider auth](./CLOUD-PROVIDER-AUTH.md): administrators running Claude on Bedrock, Vertex or Foundry host-wide through Settings env, with the isolation caveat and the Codex note
- [Permission settings](./PERMISSION-SETTINGS.md): the settings that decide when the console asks and which mode a session starts in, what an "Allow for session" answer covers, a loop that turns hooks off, and the browser tools the extension adds

## Addressing a session

`send-input` names its target in exactly one of three ways. Giving more than one is refused.

| Form | Meaning |
|---|---|
| `--project <slug> --session <id>` | One session by id. The id is scoped to the project, so a session is never addressed by id alone. `--session` takes the console session id (`consoleSessionId`, returned by `open-session` and `list-sessions`) or the id the vendor assigned (`sessionId`). |
| `--to <address>` | A session by who it is, with no id. See the address forms below. |
| `--reply` | The sender of the most recent injected message in the calling session. |

### Address forms (`--to`)

| Address | Matches |
|---|---|
| `<agent>@<project>` | a session running that named agent, for example `reviewer@my-project` |
| `<vendor>@<project>` | a plain session (no named agent) on that vendor, for example `claude@my-project` or `codex@my-project` |
| `@<project>` | any session in the project |

Each form accepts an optional `/<name>` after the project, naming one session by the name it was opened with: `reviewer@my-project/pass-2`, `claude@my-project/scratch`, `@my-project/pass-2`.

An address is at most 192 characters. `--project` may be given beside `--to`, and must then be the address's project.

### Resolution tiers

An address names a class of sessions, and the console never guesses within one. Among the sessions an address matches, the highest state tier that has any match decides:

1. running: `state` is `live` and `pendingPrompts` is empty (a turn is running).
2. `idle`: a runtime is attached, nothing is running and nothing is pending.
3. prompt-blocked: `state` is `live` and `pendingPrompts` is not empty. The session is stuck on the operator, so it ranks below an idle one.
4. `reaped`: no runtime (the idle reaper, a daemon restart). Input resumes it.

The split of `live` into running and prompt-blocked applies to resolution only. `list-sessions` and the candidates still report `live` for both, with `pendingPrompts` telling them apart.

Exactly one match in the deciding tier: the input goes to it. Several in that tier: nothing is delivered and the result is `ambiguous`, with the tied sessions as `candidates` (the exit code is 3). Lower tiers are not consulted once a higher tier matched. `answer-prompt --to` does not use the tiers: it picks the matched session that holds the named request. No match at all is `not-found` (exit code 4). An address that does not parse, or names an unknown project, is `refused`.

When a result is `ambiguous`, pick a candidate and send again with `--project <slug> --session <consoleSessionId>`, or name the session (below).

### Session names (`/<name>`)

A name makes one session addressable exactly. It is set once, when the session is opened, and cannot be changed:

```bash
clagentic-console open-session --project my-project --agent <agent> --name pass-2 --prompt "Review the open change."
clagentic-console open-session --to reviewer@my-project/pass-2 --prompt "Review the open change."
```

Both forms do the same thing. Rules, from `lib/session-directory.js` and `lib/session-input.js`:

- A name is 1 to 32 characters of `a-z`, `0-9`, `-` and `_`, starting with a letter or digit. It is compared without regard to case and stored in lowercase.
- A name has one holder per project. `open-session` refuses a name that a session of the project holds in the `live` or `idle` state; the message names that session. A name held only by reaped sessions is taken from them when the new session claims it.
- The named form is exact: `reviewer@my-project/pass-2` resolves only to the session holding that name, in any state (a reaped holder is resumed on delivery), and never falls to a different session. A name no session holds is `not-found`.
- `list-sessions` shows the name as `name`; it is `null` for an unnamed session.
- `open-session --to <address>/<name>` and `--name` together are refused: name the session one way.

## open-session

Opens a new session in a project and starts its first turn with the prompt. The call returns as soon as the first turn has started.

```
clagentic-console open-session (--project <slug> | --to <address>) (--prompt <text|-> | --prompt-file <path>)
    [--vendor <id>] [--agent <name>] [--user <username>] [--name <session-name>] [--visibility shared|private]
    [--permission-mode <mode>] [--settings <path>] [--initiator <kind>] [--context-note <text>] [--from <name>] [--from-session <id>]
```

| Flag | Required | Meaning |
|---|---|---|
| `--project <slug>` | one of `--project`, `--to` | The registered project slug. |
| `--to <address>` | one of `--project`, `--to` | Opens the kind of session the address names: `<agent>@<project>` opens that named agent, `<vendor>@<project>` a plain session on that vendor, `@<project>` the project default. It resolves no existing session, so it cannot be ambiguous. With `--to`, do not also give `--vendor` or `--agent`. A `/<name>` suffix names the new session, so do not also give `--name`. May be given beside `--project`, which must then be the address's project. |
| `--prompt <text\|->` | one text flag | The first prompt. `-` reads the prompt from stdin (a single trailing newline is removed). A value that is a single `@<path>` token naming an existing file sends that file's text; see [Prompt text from a file](#prompt-text-from-a-file). |
| `--prompt-file <path>` | one text flag | Reads the first prompt from a file (a single trailing newline is removed). Give exactly one of `--prompt` and `--prompt-file`. |
| `--vendor <id>` | no | A registered vendor, for example `claude` or `codex`. Absent: the project's default vendor. An unknown vendor is `refused`. |
| `--agent <name>` | no | A named agent from the picker's catalog (`.claude/agents/` in the project or `~/.claude/agents/`). Absent: a plain session. An unknown agent is `refused`. |
| `--user <username>` | in os-users mode | The console user the session belongs to, from its first turn; in os-users mode its agent runs as that user's Linux account. Without it the session belongs to the owner of the calling console session when the console identifies one, else to nobody, and in os-users mode the open is then `refused`. An unknown user (a console with one user has nobody to name), a user without access to the project or, in os-users mode, without a Linux account, and somebody other than the calling session's owner are `refused`, and no session is created. `send-input` has no `--user`: a session keeps its own owner. |
| `--name <session-name>` | no | The session name; see [Session names](#session-names-name). |
| `--visibility shared\|private` | no | Absent: `shared`. Any other value is `refused`. |
| `--permission-mode <mode>` | no | The mode the session starts in: `default`, `plan`, `acceptEdits`, `dontAsk` or `auto`. Absent: the server setting "Mode for sessions opened by the CLI or a trigger", which is `acceptEdits` unless an admin changed it. A mode the server or the session's agent does not allow (`bypassPermissions`, an unknown name, `auto` on an agent without it) is `refused` and no session is created. See [Session mode](#session-mode). |
| `--settings <path>` | no | A settings file the session's agent runtime loads in addition to its other settings sources (a relative path is resolved against the calling directory). See [Session settings file](#session-settings-file). |
| `--initiator <kind>` | no | Who started the turn. See [Initiator](#initiator). |
| `--context-note <text>` | no | A label. It becomes the session title (absent: `External trigger`) and is stored on the recorded message. |
| `--from <name>` | no | Declares the caller's name. See [The sender record](#the-sender-record). |
| `--from-session <id>` | no | The sending session's id at its own vendor. See [The sender record](#the-sender-record). |

Example:

```bash
clagentic-console open-session --project my-project --agent <agent> --name pass-2 \
  --context-note "Review of the open change" \
  --prompt "Review the open change and report findings."
```

Result:

```json
{
  "consoleSessionId": "12",
  "sessionId": null,
  "localId": 12,
  "vendor": "claude",
  "agent": "reviewer",
  "name": "pass-2",
  "ok": true,
  "result": "opened"
}
```

`consoleSessionId` is the console's own id and is always present. `sessionId` is the vendor-assigned id and is `null` until the vendor has assigned one. Either id is what `send-input --session` takes. The session stays open for follow-up from a person.

If the console refuses the first turn, the result is `refused` with the reason (`retryable: true` when time can lift it), and if the start fails it is `error`. The session the call created is removed, unless it was stopped or ended while starting or a person has written into it; open again if you want to.

### Session mode

A session opened here starts in a permission mode, chosen in this order: the call's `--permission-mode`, then the server setting "Mode for sessions opened by the CLI or a trigger", then `acceptEdits`. Defaults are unchanged by this: a caller that gives no flag, on a server whose setting has not been touched, opens in `acceptEdits` as it always did. The mode is saved with the session, so a follow-up, a resume and a daemon restart keep it.

```bash
clagentic-console open-session --project my-project --agent <agent> \
  --permission-mode plan \
  --prompt "Review the open change and propose fixes. Do not edit files."
```

A mode the console does not allow for that session fails the call before anything is created:

```json
{ "ok": false, "result": "refused", "reason": "permissionMode \"bypassPermissions\" refused: The bypassPermissions mode is not enabled on this server" }
```

A file-drop trigger cannot name a mode; it takes the server setting. The settings, who may change them and what turning each off does are in [PERMISSION-SETTINGS.md](./PERMISSION-SETTINGS.md).

### Session settings file

`--settings <path>` names a settings file passed to the agent runtime as an additional settings source for that session. It is additive: it adds to the user, project and local settings, and cannot remove a rule they set. A settings file can set the permission mode, permission rules and hooks for that session. A mode chosen in the console, with `--permission-mode` or as a default, wins over a mode the file names. The console does not read or interpret the file, except that when a loop's `disableAllHooks` is also in force the two are merged into one settings object (the loop's keys win) so both take effect.

The path must be absolute once resolved, exist, be a regular file and be readable by the console daemon; otherwise the call is `refused` with a reason naming the path and no session is created. An agent without the capability (for example Codex) is refused the same way. A session running as another OS user is not checked as that user: its runtime fails the turn if it cannot read the file.

The path is saved with the session and passed on every turn, including a resume and a turn after a daemon restart. If the file has since gone missing or become unreadable, the turn fails with an error naming the path; it never runs without the file. A trigger cannot name a settings file.

A session opened by an agent has only the settings the command names; it does not take over the settings file of the session it is opened from.

## send-input

Sends input to a session. The input becomes the session's next turn. A reaped session is resumed first.

```
clagentic-console send-input (--project <slug> --session <id> | --to <address> | --reply) (--prompt <text|-> | --prompt-file <path>)
    [--initiator <kind>] [--context-note <text>] [--from <name>] [--from-session <id>]
```

| Flag | Required | Meaning |
|---|---|---|
| `--project <slug>` | with `--session` | The registered project slug. |
| `--session <id>` | with `--project` | The console session id or the vendor-assigned id. An id that is not a plain id (letters, digits, `_`, `-`) is `refused`. |
| `--to <address>` | one target | See [Addressing a session](#addressing-a-session). May be given beside `--project`, which must then be the address's project. |
| `--reply` | one target | A switch, it takes no value. Answers the sender of the most recent injected message in the calling session; see below. |
| `--prompt <text\|->` | one text flag | The input. `-` reads it from stdin. A value that is a single `@<path>` token naming an existing file sends that file's text; see [Prompt text from a file](#prompt-text-from-a-file). An empty prompt is rejected. |
| `--prompt-file <path>` | one text flag | Reads the input from a file (a single trailing newline is removed). Give exactly one of `--prompt` and `--prompt-file`. |
| `--initiator <kind>` | no | See [Initiator](#initiator). |
| `--context-note <text>` | no | A label stored on the recorded message. |
| `--from <name>` | no | See [The sender record](#the-sender-record). |
| `--from-session <id>` | no | See [The sender record](#the-sender-record). |

Name the target one way only: `--session` (with `--project`), or `--to`, or `--reply`. `--reply` cannot be combined with `--project` or `--session`; `--to` cannot be combined with `--session` or `--reply`.

Examples:

```bash
# By id
clagentic-console send-input --project my-project --session 12 --prompt "Continue with step 3."

# By address
clagentic-console send-input --to reviewer@my-project --prompt "The build passed. Re-run your checks."

# By name
clagentic-console send-input --to reviewer@my-project/pass-2 --prompt "One more file to review."

# A long prompt from a file
clagentic-console send-input --to builder@my-project --prompt-file message.txt
```

A delivered result:

```json
{
  "consoleSessionId": "12",
  "sessionId": "6f1c…",
  "localId": 12,
  "vendor": "claude",
  "agent": "reviewer",
  "name": "pass-2",
  "ok": true,
  "result": "delivered",
  "resolvedBy": "to",
  "project": "my-project",
  "label": "reviewer@my-project"
}
```

When the target was named by `--to` or `--reply`, the result also carries `resolvedBy` (`to` or `reply`), `project` and `label`, so the caller learns which session took the input. `sessionId` can be `null` for a session that has no vendor id yet.

### Replying with `--reply`

`--reply` answers whoever last sent input to the calling session, without knowing their id or address:

```bash
clagentic-console send-input --reply --prompt "Done. Findings are in the change description."
```

It works only from inside a console session started by the console, because the caller is identified by two environment variables the console sets in that session: `CLAGENTIC_CONSOLE_PROJECT` and `CLAGENTIC_CONSOLE_SESSION_ID`. The verb reads them automatically; there is no flag. The sender is found by the project, vendor and vendor session id recorded with the most recent injected message, through the same lookup as `--to`, so the same tiers apply.

`--reply` is `refused`, with a reason, when:

- no session reference is set (a terminal outside the console, or a Codex session, which carries none);
- the console does not hold the calling session as a running session;
- the calling session has received no injected message;
- the most recent injected message has no recorded sender session (its sender was `declared` or `undeclared`), or recorded no vendor or vendor session id (older messages);
- the matched sender session runs as another OS user.

It is `not-found` when no session of the recorded project has the recorded vendor and vendor session id, and `ambiguous` (with candidates) when the identity matches several sessions. A reply is delivered like any other input, so its own sender is recorded the same way and the receiver can reply in turn.

## end-session

Stands one live session down. It works on a session blocked on a permission prompt, which cannot read `send-input`. It is a reap, not a delete: the session's history is kept, `list-sessions` then shows it as `reaped`, and input to its id resumes it.

```
clagentic-console end-session (--project <slug> --session <id> | --to <address>)
    [--from <name>] [--from-session <id>] [--reason <text>]
```

| Flag | Required | Meaning |
|---|---|---|
| `--project <slug>` | with `--session` | The registered project slug. |
| `--session <id>` | with `--project` | The console session id or the vendor-assigned id. |
| `--to <address>` | one target | See [Addressing a session](#addressing-a-session). The same resolution as `send-input`: an address that matches several sessions ends none and answers `ambiguous` with the candidates. |
| `--from <name>` | no | Who is ending the session, recorded as `caller:<name>` on every prompt it settles. 1 to 64 of letters, digits and `. _ @ / + -`. A label the caller gives itself, under the same OS-user trust as `send-input`. Without it the source is `user`. |
| `--from-session <id>` | no | See [The sender record](#the-sender-record). |
| `--reason <text>` | no | Added, as one line of at most 200 characters, to the notice shown in the session. |

The call needs no grant: it has the same trust as every other verb, the OS user that owns the console's config directory. What it does, in order:

1. If the session has background agents, announces the end in the session and to connected clients, naming the agents (the notice the idle reaper gives).
2. Settles every pending prompt of the session, its own and its background agents', as cancelled with reason `ended` and the source above.
3. Aborts the running turn.
4. Closes the session's query, as the idle reaper does.
5. Removes the session's automatic continue after a rate limit, if one is armed; the schedule list shows it as ended. What a person scheduled for the session stays and is sent.

The call is recorded in the outbound ledger as `end_session`.

```json
{
  "consoleSessionId": "12",
  "sessionId": "6f1c…",
  "localId": 12,
  "vendor": "claude",
  "agent": "reviewer",
  "name": "pass-2",
  "ok": true,
  "result": "ended",
  "endedBy": "caller:coordinator",
  "agents": []
}
```

| `result` | Meaning | Exit code |
|---|---|---|
| `ended` | The session was live and was stood down. `agents` lists the background agents named. | 0 |
| `already-ended` | The session has no runtime (reaped, or only in the store). It is not resumed to be ended; only an armed automatic continue after a rate limit is removed. | 0 |
| `ambiguous` | An address matched several sessions; `candidates` lists them. Nothing was ended. | 3 |
| `not-found` | No such session. Nothing changed. | 4 for `--to`, 1 for `--session` |

The runtime stops a moment after the call answers, so `list-sessions` may show `reaped` a short time later, not at the same instant.

## answer-prompt

Answers one pending operator prompt of a live session: a permission request, a plan approval, a question or a request for input. It goes through the same path as an answer given in the browser, so the prompt resolves exactly as that answer would, and the session shows who answered. Each call is one explicit act on one request; nothing answers a prompt without a call. Find the request ids with `list-sessions`, whose `pendingPrompts` lists them.

```
clagentic-console answer-prompt (--project <slug> --session <id> | --to <address>)
    --request <id> --decision <allow|deny|allow_always|text>
    [--from <name>] [--from-session <id>]
```

| Flag | Required | Meaning |
|---|---|---|
| `--project <slug>` | with `--session` | The registered project slug. |
| `--session <id>` | with `--project` | The console session id or the vendor-assigned id. |
| `--to <address>` | one target | See [Addressing a session](#addressing-a-session). The address is narrowed by `--request`, not by the tier order: the target is the one session the address matches that holds that request, whatever its tier (a prompt-blocked session is answered even when an idle twin exists). No matched session holding it is `not-found`; several holding it is `ambiguous` with the candidates. |
| `--request <id>` | yes | The request id of the pending prompt, as `list-sessions` shows it. |
| `--decision <value>` | yes | The answer, by kind (below). |
| `--from <name>` | no | Who is answering, recorded as `caller:<name>` on the prompt's resolved event, which the session shows. 1 to 64 of letters, digits and `. _ @ / + -`. A label the caller gives itself, under the same OS-user trust as `send-input`. Without it the source is `user`. |
| `--from-session <id>` | no | See [The sender record](#the-sender-record). |

| Prompt kind | `--decision` accepted |
|---|---|
| permission request | `allow`, `allow_always` (allow the tool for the rest of the session), `deny`. `allow_always` on a request that does not offer it is `invalid`. |
| plan approval | `allow`, `allow_always` (as `allow`), `allow_accept_edits`, `allow_clear_context`, `deny`. A rejection with feedback needs the feedback text, which this verb does not carry. |
| question (one question) | `skip`, or any other text, which is the answer. `allow`, `deny` and `allow_always` are not answers and are `invalid`. A prompt asking several questions can only be skipped. |
| request for input | `allow` (accept), `deny` (decline). A form that needs fields can only be declined. |

A request the operator cannot answer in the browser is not answerable here either. The call answers one request exactly once: a request the browser or another caller already settled is `already-settled` and nothing changes.

Prints one JSON object: `{ "ok", "result", "requestId", "kind", "source" }`, with the session fields and a `reason` when the call did not answer.

| `result` | Meaning |
|---|---|
| `answered` | The prompt resolved with the decision. |
| `not-found` | No pending request with that id in that session (with `--to`: in any session the address matches), or the session has no runtime. Nothing changed. |
| `already-settled` | The request was settled before this call; `settledBy` names its source when the session recorded one. Nothing changed. |
| `invalid` | The kind does not accept the decision; `reason` says why. The prompt stays pending. |
| `ambiguous` | `--to` matched several sessions; `candidates` lists them. Nothing was answered. |

The call is recorded in the [outbound ledger](#list-outbound) as verb `answer_prompt`, with the request id and kind and never the decision. The same caller trust applies as for `send-input` and `end-session`: the daemon's OS user on `daemon.sock`, with no per-session ownership check beyond it, in single-user, multi-user and os-users modes alike.

## list-sessions

Read-only. Lists the sessions the console holds, newest activity first. Every session recorded in the console's own store can be listed, whether or not it has a runtime; a session started outside the console is not. Background helper sessions are not listed. Without `--state` the live and idle sessions are listed, plus every reaped agent session that `end-session` did not stand down and that was active in the last 7 days, so an unloaded lane that may hold work stays visible after a reap or a daemon restart. Each row carries `ended`: `{ "by", "at" }` when `end-session` stood the session down, `null` otherwise; input to the session clears it. A stood-down reaped session is listed only as the newest session of an agent lane (a project and a named agent) that has no live or idle session. Other reaped sessions pile up with every idle reap and daemon restart and are left out, as are reaped plain sessions with no agent. A session stood down before this release has no record and lists as open for 7 days. Add `--state any` for every session, as releases before this default did. Each row is compact unless `--verbose` is given.

```
clagentic-console list-sessions [--project <slug>] [--agent <name>] [--vendor <id>] [--state <live|idle|reaped|any>[,...]] [--limit <n>] [--verbose]
```

| Flag | Meaning |
|---|---|
| `--project <slug>` | Only this project. An unknown project is `refused`. |
| `--agent <name>` | Only sessions running this named agent. Compared by slug, so `Agent-A` and `agent-a` are one agent. |
| `--vendor <id>` | Only sessions on this vendor (case-insensitive). |
| `--state <list>` | Only sessions in these states: one of `live`, `idle`, `reaped`, several as a comma list (`live,idle`), or `any` for every state. Without `--state`, the default above applies; an explicit value is an exact match and adds no reaped row. An unknown name is `refused`, and the reason lists the valid names. `live` is a running turn or a session blocked on a pending prompt, so it includes sessions waiting on the operator; read `pendingPrompts` to tell them apart. Every row carries `pendingPrompts` whatever the filter. |
| `--limit <n>` | At most `n` rows, the newest. Applied after the filter and the sort, so `--limit 1` is the most recent match. `total` in the result still counts every row the filter shows. |
| `--verbose` | The full record per row, and `host` on the result. See below. |

The filters combine. Each of these is one command, with nothing piped or filtered:

```bash
clagentic-console list-sessions --project my-project
clagentic-console list-sessions --project my-project --agent <agent> --limit 1
clagentic-console list-sessions --project my-project --state live,idle
clagentic-console list-sessions --agent <agent> --state any --limit 5
```

Result, compact (the default):

```json
{
  "ok": true,
  "result": "listed",
  "count": 1,
  "total": 1,
  "sessions": [
    {
      "consoleSessionId": "12",
      "sessionId": "6f1c…",
      "project": "my-project",
      "label": "reviewer@my-project",
      "name": "pass-2",
      "state": "live",
      "lastActivity": "2026-10-22T14:03:11.000Z",
      "pendingPrompts": [
        {
          "requestId": "…",
          "kind": "permission",
          "tool": "Bash",
          "summary": "…",
          "ageSeconds": 42
        }
      ]
    }
  ]
}
```

`count` is the rows returned, `total` the rows that matched before `--limit`.

| Field | Meaning |
|---|---|
| `consoleSessionId` | The console's id for the session, scoped to the project. |
| `sessionId` | The vendor's id, or `null` if none has been assigned yet. |
| `project` | The project slug. |
| `label` | `<agent>@<project>`, or `<vendor>@<project>` for a plain session: the same string `--to` accepts. |
| `name` | The session name set at open, or `null`. |
| `state` | `live` (a turn is running, or the session is blocked on a pending prompt), `idle` (a runtime is attached, nothing is running, nothing is pending) or `reaped` (no runtime; input resumes it). A non-empty `pendingPrompts` on a `live` row means it is waiting on the operator, not running. |
| `lastActivity` | ISO 8601 time of the last activity (falling back to creation time), or `null`. |
| `pendingPrompts` | The operator prompts the session is blocked on, oldest first; an empty array when it waits on nothing. |

With `--verbose` each row also carries `agent`, `vendor`, `title` (empty string if none), and these fields, which are also on the `candidates` of an `ambiguous` refusal:

| Field | Meaning |
|---|---|
| `openedAt` | ISO 8601 time the session was created, or `null`. |
| `opener` | Who started the session: `{ kind, name, project, initiator }` from the sender record of its first message, or `null` when that message is not in the history the console holds in memory. |
| `lastInjectedSender` | `{ project, vendor, sessionId, name }` of the newest message that came from another session or an automation, or `null`. Read from the history in memory, so an older message than that window is not seen. |
| `turnCount` | Turns completed in the session. |
| `midTurn` | `true` while a turn is running. |
| `memory` | `{ heapEntries }`: how many history entries the console holds in memory for the session. |

The result carries `host`: `{ memAvailableMB, newWorkRefused }`. `memAvailableMB` is the host's free memory (`null` where it cannot be read). `newWorkRefused` is `true` while the console is refusing new sessions and agent work under memory pressure or a drain. It is a read for checking capacity before adding load, not a limit: the console's own refusal stays the backstop.

`pendingPrompts` tells a session that is waiting on an answer from one that is working: a session blocked on a prompt is still `live`. Each element is `{ requestId, kind, tool, summary, ageSeconds }`. `kind` is the prompt kind (`permission`, `plan`, `ask_user`, `elicitation`), `tool` the tool name or `null`, `ageSeconds` the whole seconds since the prompt opened, and `summary` the one-line text the permission banner already shows for a tool call (empty for other kinds). A question's or form's text and a plan's content are never included. Without `--verbose` no tool input beyond that line is included either.

With `--verbose` each element also carries `toolInput`: for a `permission` prompt, the tool's input exactly as the harness received it (for `Bash`, `toolInput.command` is the full command, byte for byte, with no bound and no control-character stripping), and `null` for `plan`, `ask_user` and `elicitation`. The element's `requestId` is the id `answer-prompt --request` takes, so a caller can read in full what it would allow before it answers. This is what the operator's browser permission card already shows. **`--verbose` returns a pending prompt's full input, including any secret in a command, to any caller that can run `list-sessions` as that OS user.** Use the compact form where that is not wanted. The `candidates` of an `ambiguous` refusal carry no `toolInput`. The list is read from the daemon's memory; an answered, expired or cancelled prompt is gone from the next call. An older daemon's entries lack the field: treat a missing `pendingPrompts` as "not reported", not as "nothing pending".

## list-outbound

Read-only. Lists the calls one session made with `send-input`, `open-session` and `schedule-input create`, oldest first: where each went, what was said, when, and why it was sent. It answers "what did that session tell the others", which no other verb does: a delivered prompt is in the target's own history, but nothing there gathers one sender's calls, and a refused call leaves nothing there at all. It returns the outbound calls only, never any other part of a session's transcript.

```
clagentic-console list-outbound --session <id> [--project <slug>] [--since <dur>] [--kind sent|opens|schedules] [--verbose]
```

| Flag | Required | Meaning |
|---|---|---|
| `--session <id>` | yes | The sending session's vendor session id (`sessionId` in `list-sessions`). A console id is refused: a daemon restart renumbers console ids, so one number can name different sessions over the ledger's retention. An all-digit value is refused with that reason. |
| `--project <slug>` | no | Only the sender in this project. A vendor id that senders in several projects hold is `ambiguous` (exit 3) until this is given. |
| `--since <dur>` | no | Only calls from this long ago: `90` (minutes), `10m`, `2h`, `1h30m`, `3d`. |
| `--kind sent\|opens\|schedules` | no | `sent` for `send-input` calls, `opens` for `open-session` calls, `schedules` for `schedule-input create` calls. Default: all three. |
| `--verbose` | no | The full record of each call and the calls whose sender only named itself, as below. Without it each call is a compact row. |

```bash
clagentic-console list-outbound --session 4f1c9d2e-7a3b-4c55-9e0a-1b2c3d4e5f60
clagentic-console list-outbound --session 9b2e4c1a-5d3f-4a68-8c70-2e1f3a4b5c6d --project my-project --since 2h --kind sent
```

Without `--verbose` each message is a compact row: `ts`, `kind`, `result`, `reason` (when it did not go through), `initiator`, `prompt` (and `promptWithheld` when it is withheld) and a `target` of `project`, `sessionId`, `agent`, `name` and `address`. The result carries `session`, `count` and `unattributedCount`; the unattributed calls themselves, `retentionDays` and the explanatory notes are left for `--verbose`.

The full result, with `--verbose`:

```json
{
  "ok": true,
  "result": "listed",
  "retentionDays": 30,
  "session": { "id": "12", "project": "my-project" },
  "count": 1,
  "messages": [
    {
      "ts": "2026-03-01T20:01:12.345Z",
      "verb": "send_input",
      "kind": "sent",
      "result": "delivered",
      "messageId": "0b7f0e0a-8f43-4c1e-9d55-2a6a0c4f7b11",
      "initiator": "trigger",
      "contextNote": "build passed",
      "sender": { "kind": "extracted", "attribution": "extracted", "name": "builder@my-project", "project": "my-project", "sessionId": "12", "cliSessionId": "4f1c9d2e-7a3b-4c55-9e0a-1b2c3d4e5f60", "agent": "builder" },
      "target": { "project": "my-project", "sessionId": "9", "cliSessionId": "a8d2...", "agent": "reviewer", "address": "reviewer@my-project" },
      "prompt": "The build passed. Re-run your checks."
    }
  ],
  "unattributedCount": 0,
  "unattributed": [],
  "unattributedNote": "..."
}
```

Each message carries `ts`, `verb` (`send_input`, `open_session` or `schedule_input_create`), `kind` (`sent`, `opens` or `schedules`), `result` (the same vocabulary as the send itself, except that a delivery is always `delivered`, even when the session had to be resumed first: `delivered`, `not-taken` for an input the turn ended without (with `notTakenAt`, the time; the answer to `send-input` itself never says it), `opened`, `scheduled` for a create that made a record, `refused`, `not-found`, `ambiguous`, `error`) and `reason` when it did not go through, `messageId` for a delivery (the same id the target's history and the per-message sender record carry), `initiator`, `contextNote`, the `sender`, the `target` (project, console and vendor session ids, agent, the `address` or requested id the caller gave) and the `prompt`. A call that was refused or failed is listed too, with its reason.

If the ledger itself cannot be read (for example a permission error on its directory), `list-outbound` does not answer with an empty list: it exits 1 with `"result": "error"`, a `reason` naming the path and the errno, and a `code`. Only a ledger that was never written, or has no entry in range, lists as empty.

### Whose calls are listed

Only calls from a sender the console identified, an `extracted` sender (see [Who sent it](#who-sent-it)), are filed under that session. A call that only named itself with `--from`, or named nobody, cannot be tied to a session reliably, so it is never listed as the session's own. If such a call gave `--from-session` with this session's vendor id, it appears in `unattributed` instead, with `attribution: "unverified"`. That list is a lead, not a record of this session. No sender is ever shown as verified.

### The prompt text is not always returned

The ledger stores the full prompt for a target that runs as the daemon's OS user (see below), and the same prompt is in the target session's own history. For a target that runs as another OS user (os-users mode), and for an entry that did not record the OS user of its target, the text is never stored: the ledger keeps the metadata, `promptWithheld`, `promptWithheldReason` and, when a context note was sent, `contextNoteWithheld`. That decision is made when the entry is written, so no caller and no later mode, including switching os-users off, can return it. For the text that is stored, `list-outbound` returns it to a caller who could already read it, and withholds it otherwise. A withheld call is listed with all its metadata, `prompt` is `null`, `promptWithheld` is `true` and `promptWithheldReason` says why. The `contextNote` is withheld with it (`contextNoteWithheld` is `true`), because it is message content too.

The socket is mode 0700 and the caller must be the daemon's own OS user. That user already owns, and can read, the history of every session that runs as it, so withholding the text from it would protect nothing.

| Caller | Prompt text |
|---|---|
| The daemon's OS user on `daemon.sock`, in single-user or multi-user mode | Returned for every target whose session runs as the daemon's OS user, which is every target unless os-users mode is on. |
| The daemon's OS user on `daemon.sock`, in os-users mode | Returned for a target that runs as the daemon's OS user. For a target that runs as another OS user, and for an entry that did not record the OS user of its target, the text was never stored, so only the metadata is returned. The OS user is recorded in the entry when it is written (`target.runsAs`), never derived from a console session id, which a restart renumbers. |
| A console user (a future transport that authenticates one) | Returned for a target the user can read: they can access the project, and they own the session or it is shared. Withheld for another user's private session, for a project they cannot access and for a session the console no longer holds. Text for a session that runs as another OS user was never stored. |

### Retention, location and privacy

The ledger is written by the daemon, one JSON line per request, when `send-input` or `open-session` is answered (by the CLI or the file drop): at the delivery, or when the request is refused, not found, ambiguous or fails. A `schedule-input create` made through the CLI leaves one line too, whether it made a record (`scheduled`, with the record id, once or recurring, and the timing) or was refused (with the reason); a create from the clock button in the browser is a person's action and leaves none. The console's own turns are recorded as well, with the console as the sender: each delivered scheduled firing (initiator `scheduled` or `scheduled-now`, carrying the scheduled-input record id and who created it) and each turn a loop composes (an iteration, a judge, a judge-writing or a loop-file crafting turn, initiator `loop`). A firing answered busy, refused or error writes nothing, and a human message queued into a loop is not the console's turn. These are not a session's calls: `list-outbound` never lists them, as a session's call or as unattributed.

- **Where.** `~/.clagentic/console/outbound/` (the console data directory, mode 0700; files mode 0600). `sessions/<project>/<sender>.jsonl` holds identified senders, one file per sender, named by the vendor session id. `unattributed/` holds calls whose sender only named itself or nobody. `automation/<project>/<initiator>.jsonl` holds the console's own turns (sender kind `automation`, attribution `console`), filed by the target's project; the same retention, modes and withholding apply.
- **What is stored.** For each request: time, verb, result and reason, message id, initiator, context note, the sender, the target and the **full prompt text**. The prompt is stored in the clear, as it is in the target session's history, except for a target that runs as another OS user (or whose OS user was not recorded), whose prompt and context note are never stored. Treat the directory like the session history: the same OS user can read it, and a backup of the console data directory contains it.
- **How long.** 30 days by default. Older entries are deleted when the daemon starts and every six hours, and are never returned by `list-outbound` once expired.
- **Configuration.** Set it in Server Settings (admins), with `clagentic-console settings set outboundRetentionDays <days>`, or as `outboundRetentionDays` in `~/.clagentic/console/daemon.json`: a whole number of days from 0 to 3650. `0` turns the ledger off: it stops recording and deletes the existing entries at the next prune, so the history already kept is lost. An invalid value is ignored (30 days apply) and a warning is logged. The value is read each time it is used, so a change needs no restart.
- **Who may read it.** The files, by the daemon's OS user. `list-outbound`, over the daemon's owner-only socket, under the rule above: prompt text goes to a caller who can already read the stored text.

## Scheduled input

Scheduled input is text the console sends into one session at a later time. It is a feature for people and agents alike: a person uses the clock button next to the message box, an agent or a script uses `clagentic-console schedule-input`. Both make the same record, show in the same list and use the same firing path, so a schedule made in the browser appears in the CLI's list and the reverse.

There are two kinds:

| Kind | What it does |
|---|---|
| **Once** | Sends one time, at a time you give: in N minutes, or at a clock time. |
| **Repeat** | Sends every N minutes, from one minute to 24 hours, and always has an end: until a clock time, or for N times. A repeat with no end is refused. |

Scheduling is never always-on. Every record has a time it ends, and the caller sets it.

### From the browser

1. Click the clock button next to the message box. A small panel opens.
2. Choose **Once** or **Repeat**.
   - **Once:** type minutes (`In 10 min`) or a clock time (`At 20:01`, for example just after an 8 pm limit reset).
   - **Repeat:** type the interval in minutes (`Every 30 min`) and an end, either `Until 21:00` or `For 4 times`.
3. The panel says when the message will go before anything is armed, for example `Sends today at 20:01.` A clock time that has already passed today means tomorrow, and the panel says `tomorrow`. Clock times use the browser's local time zone.
4. Press **Schedule**, then type your message and press Send as usual. The message does not go now: it appears as a scheduled-message bubble at the end of the chat, with its next time and **Send now** and **Cancel**.
5. The same panel lists the session's armed scheduled messages, with their kind, next time and end, and Send now and Cancel for each. A repeat is labelled `Scheduled repeat`, a one-time message `Scheduled message`. The console's own automatic continue after a rate limit is listed as `Automatic resume after rate limit`.

The browser schedules only for the session on screen. A session can hold 5 armed scheduled messages; at 5 the clock button is off until one is cancelled or sent (the bubbles keep their Cancel).

### From a shell

```
clagentic-console schedule-input create --session <id> [--project <slug>]
    (--in <dur> | --at <time> | --every <dur> (--until <time> | --count <n>))
    (--prompt <text|-> | --prompt-file <path>)
clagentic-console schedule-input list [--session <id>] [--project <slug>] [--state armed|done|ended|any] [--verbose]
clagentic-console schedule-input delete --id <id> [--project <slug>]
```

`schedule-input list` prints compact rows (`id`, `project`, `sessionId`, `kind`, `state`, `preview`, `nextAt`, `every`, `firedCount`, and `waiting` while it waits); `--verbose` prints the full record of each (adding `createdBy`, `at`, `until`, `count`, `lastFiredAt`, `lastOutcome` and `endReason`). A store health report (`store`, `storeErrors`) is always printed.

All options are flag/value pairs (`--verbose` takes no value), so each command shape can be allow-listed (see [Suggested allow rules](#suggested-allow-rules)).

`create`:

| Flag | Required | Meaning |
|---|---|---|
| `--session <id>` | yes | The session to send into: the console session id or the vendor-assigned id, as `send-input --session` takes. It may be any session of the project; the CLI is not limited to the caller's own. |
| `--project <slug>` | when not inside a console session | The project the session is in. Inside a console session it defaults to that session's own project. |
| `--in <dur>` | one timing flag | Once, after this long. |
| `--at <time>` | one timing flag | Once, at this local time. |
| `--every <dur>` | one timing flag | Repeat at this interval. The first send is one interval from now. |
| `--until <time>` | with `--every`, or `--count` | The repeat ends at this local time. |
| `--count <n>` | with `--every`, or `--until` | The repeat ends after this many sends (1 to 1000). |
| `--prompt <text\|->` | one text flag | The text to send. `-` reads it from stdin (a single trailing newline is removed). |
| `--prompt-file <path>` | one text flag | Reads the text from a file (a single trailing newline is removed). Use it for long or multi-line text. |

Exactly one of `--in`, `--at`, `--every`. `--until` and `--count` belong to `--every`, and a repeat needs exactly one of them.

`<dur>` is a number of minutes or a run of `s`, `m`, `h` and `d` parts: `90`, `10m`, `2h`, `1h30m`. `<time>` is a local `HH:MM` (24-hour), or a local `YYYY-MM-DDTHH:MM`. Times are read in the caller's own time zone. An `HH:MM` that has already passed today means tomorrow, and the result shows the absolute time it resolved to, so a mistake is visible:

```bash
# Once, in ten minutes
clagentic-console schedule-input create --session 12 --project my-project --in 10m \
  --prompt "Check whether the deploy finished."

# Once, at a clock time (tomorrow if 08:00 has passed)
clagentic-console schedule-input create --session 12 --project my-project --at 08:00 \
  --prompt "Start the morning review."

# A repeat every 30 minutes, until 21:00
clagentic-console schedule-input create --session 12 --project my-project --every 30m --until 21:00 \
  --prompt "Wake up and report where the build stands."

# A repeat every 2 hours, four times, with the text from a file
clagentic-console schedule-input create --session 12 --project my-project --every 2h --count 4 \
  --prompt-file message.txt

# From inside a console session, for itself (the project defaults to the caller's own)
clagentic-console schedule-input create --session "$CLAGENTIC_CONSOLE_SESSION_ID" --every 20m --count 6 \
  --prompt "Check the queue again."
```

Result:

```json
{
  "ok": true,
  "result": "scheduled",
  "record": {
    "id": "si_3f9a1c7b2e",
    "sessionId": "6f1c…",
    "kind": "recurring",
    "state": "armed",
    "preview": "Wake up and report where the build stands.",
    "createdBy": "reviewer@my-project",
    "at": null,
    "nextAt": 1793000000000,
    "every": 1800000,
    "until": 1793010000000,
    "count": null,
    "firedCount": 0,
    "lastFiredAt": null,
    "lastOutcome": null,
    "endReason": null
  },
  "project": "my-project",
  "resolved": {
    "every": 1800000,
    "firstAt": 1793000000000,
    "firstAtLocal": "2026-10-22 19:30",
    "until": 1793010000000,
    "untilLocal": "2026-10-22 21:00",
    "tomorrow": false
  }
}
```

`createdBy` records who made the schedule: the calling console session as `<agent>@<project>` (or `<vendor>@<project>`), the plain `cli` outside a session, `browser` or `browser:<user>` for the clock button, `rate-limit` for the console's own automatic continue, and `not-taken` for [the notice of a message not taken](#delivery-semantics). A record also has `onBehalfOf`, a username, where the text is sent for a person: the clock button's person, or the owner of the console session `schedule-input` was run from. That person did not necessarily make it: the page says "by" with what `createdBy` names, never with `onBehalfOf`. A text is not sent by itself once the `onBehalfOf` person has lost access to the session (`lastOutcome` says why); in the page it is cancelled or sent at once only by that person, the session's owner or an administrator. A once record has `at`; a repeat has `every` and `until` or `count`. `nextAt` and the other times are milliseconds since the epoch. `resolved` repeats the times in the caller's local time (`atLocal`, `firstAtLocal`, `untilLocal`, as `YYYY-MM-DD HH:MM`) and says whether a clock time rolled over to `tomorrow`; for a once record it is `{ at, atLocal, tomorrow }`.

`list` prints `{ "ok": true, "result": "listed", "count": N, "inputs": [...] }`: for each record its `id`, `project`, `sessionId`, `kind`, `state`, `preview` (the start of the text), `nextAt`, the end (`until` or `count`), `firedCount`, `lastOutcome` (`delivered`, `resumed-and-delivered`, or why the last attempt was skipped or failed), `endReason` and `createdBy`. The default is the armed records of every project, soonest first; `--state done`, `ended` or `any` shows finished ones too (the last 20 per project are kept). `--session` and `--project` narrow it.

`delete --id <id>` cancels a record and removes it; `--project` is only needed to narrow the search, since an id is unique. An unknown id is `not-found`. A record whose text is being sent at that moment is not deleted: the answer is `busy` (exit 1) with the reason "that scheduled input is being sent; try again in a moment", and the record is unchanged. Try again once the send is over. The CLI has no send-now verb: use `send-input` for an immediate send.

Exit codes: `0` when the request was acted on (scheduled, listed, deleted), `1` when it was refused, not found or failed. A usage mistake (an unknown option, a missing value, conflicting timing flags, a repeat with no end) prints the usage line to stderr and exits 1 without contacting the daemon.

### Rules

- **The limits.** `--every` from 1 minute to 24 hours. At most 5 armed records per session; a sixth is refused. The automatic continue after a rate limit still counts toward the 5 but is never refused for it, so a person's own schedules can never make a rate-limited session lose its resume. The same holds for the notice of a message not taken. A once record may be at most 366 days ahead.
- **One session, never another.** A record targets exactly one session and never moves to a different one. There is no address resolution when it fires. It is stored under the session's vendor-assigned id, which survives a restart; a session that has not run its first turn has no vendor id yet, so a record armed on it is keyed by the console id. Such a record is upgraded to the vendor id as soon as the session has one; if the daemon restarts first it is `ended` ("the session had not started when the daemon restarted") at the next start, because the console id is renumbered by a restart and could name another session. Records keyed by the vendor id survive a restart.
- **It goes through `send-input`'s path.** At its time the text is delivered into the session the way `send-input` delivers: into the running query, or, for a session whose runtime was reaped, by resuming it by id first. No new session is created. The chat shows it as the automation (`Scheduled message`, labelled `scheduled message` or `scheduled repeat`), never as a person's turn.
- **Mid-turn firings are skipped.** If the session is in the middle of a turn when a record is due, nothing is sent; the console tries again every 15 seconds and sends once the session is idle. For a repeat, only one send is made when the turn ends (missed sends are not made up in a burst), and the next send is one interval after that delivery.
- **Send now is the exception.** A person pressing Send now forced the send, so it is not skipped: it goes into the running turn, as `send-input` does, with the initiator `scheduled-now`. If that turn ends before the agent confirms the text, the record's `lastOutcome` reads `not taken: <reason>` and it is not sent again. Send now on a repeat counts as one of its sends and the next is one interval later.
- **A repeat's next time is the delivery time plus the interval.** It ends at its `--until` time or after its `--count` sends and is then `done`.
- **Downtime.** Records are kept on disk, per project in `~/.clagentic/console/scheduled-input/`, and survive a daemon restart. A once record whose time passed while the daemon was down is sent once, a few seconds after startup, rather than lost. A repeat is not caught up: it sends at most once, then carries on from that delivery; if its end passed while the daemon was down it is `done` without a send.
- **Ended.** A record is `ended` when its session is closed or deleted. A session whose runtime was only reaped is not ended: the next send resumes it by id. A record that reached its end is `done`.
- **A successor arms its own.** When one session hands off to another, the outgoing session deletes its schedules and the successor arms its own as a step of the handoff. Nothing is inferred from an address, and a record never follows a session to its successor.
- **Failures.** A send that fails is retried every 30 seconds; after 10 failures in a row the record ends with the reason.
- **Waiting.** A send refused for a reason time can lift (memory, the session limit) is not a failure or a send: the record shows `waiting` (`since`, `reason`) and is tried again after 30 seconds, then after twice the last pause, at most 10 minutes. A repeat ends at its end time even while it waits. A start a person stopped is not sent again. Nor is a start that broke after the agent already had the text: `lastOutcome` says that it could not be confirmed.
- **At most once.** The record is advanced and saved before its text is delivered, so a restart or crash around a delivery can lose that one send but never makes it twice. If the list cannot be saved, nothing is delivered: the project's firing stops, is logged, and is retried every 30 seconds until a save works. `schedule-input list` then answers `store` (one project) or `storeErrors` (all projects) with `state` `unhealthy`. If a store file is unreadable and cannot be moved aside, the project's store is `read-only`: nothing is saved or delivered and the file is left as it is, until the file is fixed and the daemon restarted. Creating or deleting a record whose change cannot be saved is refused with `error`. If the list cannot be saved after a text was delivered, the record keeps its saved `sending` outcome and is not delivered again.
- **The browser's limit.** At 5 armed records the clock button still opens the panel, where Send now and Cancel work; only Schedule is off, with the reason shown.

## settings

`settings` reads and changes server-wide settings by key, so an agent needs no browser. Nine keys today:

- `promptExpiryMinutes`: how many minutes an unanswered operator prompt waits before it expires (a whole number from 0, meaning no expiry, up to 35791; default 30). A value applies to the next prompt opened; a prompt already open keeps its deadline.
- `chatWidth`: the conversation width a person gets until they choose their own in Appearance, one of `compact` (640 px), `comfortable` (820 px, the default), `wide` (1040 px) or `full` (the whole pane). A person's own choice always wins; the width applies above 768 px and a phone is always full width. A value applies the next time a page loads.
- `sessionListAvatars`: whether session lists show the avatar of the agent that runs a session (`true`, the default, or `false`), for a person who has not chosen in Appearance.
- `memAvailableMinMB`: the free-memory floor in MB below which a new query is held (a whole number from 0, where 0 turns the gate off; default 1024).
- `tokensPerMbHeadroom`: the context tokens counted per MB of cgroup headroom (a whole number from 10 to 500; default 240).
- `liteAutoEnroll`: whether a project added to the server is enrolled in Clagentic: Lite when Lite is installed (`true` or `false`; default `false`). In OS-level mode only a private project that names no other person is, as its owner's account.
- `triggerTurnOrigin`: the origin the Claude runtime is told for turns from `open-session`, `send-input` and trigger files (`scheduled-trigger`, the default, or `peer`). It changes no permission. See [PERMISSION-SETTINGS.md](./PERMISSION-SETTINGS.md).
- `promptReminders`: the reminder schedule for unanswered prompts, one object `{ "enabled": true, "scheduleMinutes": [5, 15, 30], "repeatMinutes": 60 }` (the default). Each interval is at least 1 minute and the schedule has at least one entry; a field left out takes its default. `clagentic-console settings set promptReminders '{"enabled":false}'`. The next sweep uses a change; no restart.
- `outboundRetentionDays`: how many days the outbound ledger keeps what sessions sent (a whole number from 0, which turns the ledger off, to 3650; default 30).

```bash
clagentic-console settings get <key>
clagentic-console settings set <key> <value>
clagentic-console settings list
```

`<value>` is read as JSON when it parses (`10` is a number, `true` a boolean) and as a string otherwise. The daemon validates it with the same rule the Settings page uses, so a value the page refuses is refused here, with the same reason, and nothing is saved.

```bash
clagentic-console settings set promptExpiryMinutes 10
# { "ok": true, "result": "saved", "key": "promptExpiryMinutes", "value": 10, "default": 30 }

clagentic-console settings get promptExpiryMinutes
# { "ok": true, "result": "read", "key": "promptExpiryMinutes", "value": 10, "default": 30 }

clagentic-console settings list
# { "ok": true, "result": "listed", "settings": [ { "key": "promptExpiryMinutes", "value": 10, "default": 30 }, { "key": "chatWidth", "value": "comfortable", "default": "comfortable" } ] }

clagentic-console settings set promptExpiryMinutes -1
# { "ok": false, "result": "refused", "reason": "promptExpiryMinutes must be a whole number of minutes from 0 (no expiry) to 35791.", "key": "promptExpiryMinutes", "value": 10, "default": 30 }
```

`value` in a `saved` answer is read back from the daemon's own state after the change, not echoed from the request. A `refused` answer shows the unchanged current value. Setting the default removes the key from `daemon.json`. Open Settings pages receive the new value at once.

Exit 0 for `read`, `saved` and `listed`; exit 1 for `refused`, `unknown-key` and `error`. A usage error (a missing key or value, an extra argument) prints usage to stderr and exits 1 without contacting the daemon; `settings --help` prints usage and exits 0.

### Who may set

The IPC path has no per-user authorisation. The socket is closed to group and others by its own mode, so any process running as the daemon's OS user can set server-wide settings. That is the same trust the other IPC writers (`set_mem_available_threshold`, `set_keep_awake` and the rest) rely on. The WebSocket path keeps its own admin check; this verb does not go through it.

## Delivery semantics

- **Push, not poll.** Input is pushed into the target session when the call is made. There is no inbox to poll and no queue the receiver must drain. The call returns after the session's query has actually started or accepted the input.
- **Mid-turn input is queued into the running turn.** If the session has a running query (`live` or `idle` with a runtime), the input is pushed into it and the result is `delivered`. When a turn was running, the answer also carries `waitsForTurn: true`: the agent has not taken the input yet.
- **Delivered means the agent took it.** If the turn ends first (a Stop, `end-session`, a restart of the console, a process that dies), the input is not sent again by itself. The target session says in one line that the turn ended before the agent confirmed the message, `list-outbound` shows that call as `not-taken` with the reason, and the team view shows the same, a Fire now included. The agent names what it has taken on its next reply, so a turn cut off just then may have acted on the message: look before sending it again.
- **The sender is told.** When the sender is a session of this console that is still there and was not ended on request, it gets one notice: to whom the message went, when, the first 80 characters of its own text, why, and that it was not sent again. The notice is a scheduled input of the sender's own session (`createdBy` `not-taken`), due at once: it waits for the end of the sender's turn and for room like any other, and can be cancelled. A sender that only named itself with `--from` or named nobody, and the console's own text (a scheduled input, a loop turn, the notice itself), are not told. The notice reaches only a sender the console found from its own records ([extracted](#who-sent-it)): a Codex session, which carries no session reference, and a session that runs as another Linux account are not told this way. `list-outbound` still shows `not-taken` wherever it lists the call.
- **Where this is not known.** For an agent that does not report what it has taken (Codex), `delivered` means handed over, nothing more. A console that crashes or is killed cannot tell either, and the call stays `delivered`.
- **A reaped session is resumed.** If the session's runtime has ended, it is resumed on its own vendor and agent from the console's store, and the input starts its next turn. The result is `resumed-and-delivered`. A resume for injected input does not move any connected browser off the session it is viewing.
- **Only the console's own store is asked.** A session started outside the console (a vendor CLI run by hand) is not addressable. An id the store does not hold is `not-found`.
- **Refused turns.** A turn the console will not start is `refused` with the reason. It has `retryable: true` when time can lift it (memory pressure, the limit of active sessions); try again later.
- **No human turns.** Injected input is never recorded as a person's turn. See [Initiator](#initiator).

## Results and exit codes

The `result` field of the JSON, and the process exit code:

| `result` | Meaning | Exit code |
|---|---|---|
| `opened` | `open-session` started a new session. | 0 |
| `delivered` | The input went into the session's running query. | 0 |
| `resumed-and-delivered` | A reaped session was resumed and took the input. | 0 |
| `listed` | `list-sessions` answered. | 0 |
| `ended` | `end-session` stood a live session down. | 0 |
| `already-ended` | `end-session` found the session without a runtime; only an armed automatic continue after a rate limit is removed. | 0 |
| `answered` | `answer-prompt` resolved the prompt. | 0 |
| `already-settled` | `answer-prompt` found the request already settled; nothing changed. | 1 |
| `invalid` | `answer-prompt`: the prompt's kind does not accept the decision; the prompt stays pending. | 1 |
| `ambiguous` | An address (or `--reply`) matched several sessions in its deciding tier; `candidates` lists them. Nothing was delivered. | 3 |
| `not-found` | `--to` or `--reply` matched no session. | 4 |
| `not-found` | `--session` named a session the console does not hold. | 1 |
| `refused` | The request is invalid or not allowed; `reason` says why (unknown project, vendor, agent or visibility, bad initiator, bad name or address, a name already held, an empty prompt, an unsafe id, conflicting targets), or the console refused the turn (settings file, session limit, memory, context size, sign-in, access). Not a failure to deliver. | 1 |
| `error` | Delivery was attempted and failed, or the daemon could not be reached. `retryable` says whether sending again can help. | 1 |

`schedule-input` answers `scheduled`, `listed` or `deleted` (exit 0), and `refused` (an invalid request: a bad interval or time, no end on a repeat, the limit of 5, an unknown project), `not-found` (an unknown session or id), `busy` (a delete of a record that is being sent) or `error` (exit 1). See [Scheduled input](#scheduled-input).

`settings` answers `read`, `saved` or `listed` (exit 0), and `refused` (the value is not valid for the key, `reason` says why), `unknown-key` or `error` (exit 1). See [settings](#settings).

A CLI usage mistake (an unknown option, a missing value, a missing target or `--prompt`) prints the usage line to stderr and exits 1 without contacting the daemon.

`refused` and `error` results carry `ok: false`, `result` and `reason`; some carry `retryable`. For a send whose turn failed to start, `retryable: true` is safe: the input was not delivered, so sending again cannot deliver it twice.

## The sender record

Injected input is not typed by the person at the browser, so the console records who sent it and never borrows the operator's identity. **An agent's message is never recorded as the human's.**

### Initiator

`--initiator` names what started the turn. Accepted values:

| Value | Meaning |
|---|---|
| `trigger` | Input from a script, a file drop or an agent. This is the default when `--initiator` is absent. |
| `scheduled` | A scheduled input the console sent at its time (see [Scheduled input](#scheduled-input)). `send-input` accepts the value too, but only the console's own firing is recorded as the automation. |
| `scheduled-now` | A scheduled input sent early with Send now. |
| `loop` | One iteration of an automated loop. |

`human` is refused: human turns come only from the authenticated browser. Any unknown value is refused too, with the accepted list in the reason. For an agent or a script, leave `--initiator` out.

### Who sent it

Each injected message is recorded with a sender, in this order of precedence:

| `senderKind` | How the console knows |
|---|---|
| `extracted` | The caller is a process the console started, and it passed the session reference from its environment (`CLAGENTIC_CONSOLE_PROJECT`, `CLAGENTIC_CONSOLE_SESSION_ID`). The console resolves the pair in its own store and shows the sender as `<agent>@<project>` (a plain session uses its vendor, for example `claude@my-project`). Claude sessions carry the reference; Codex sessions do not. A same-user process can copy the two variables, so `extracted` is not proof against that. |
| `declared` | The caller named itself with `--from <name>` (at most 64 characters, no control characters, else `refused`). Self-reported and unverified. |
| `undeclared` | The caller named nobody. |
| `automation` | A turn the console composed itself (scheduled, run-now, loop). |
| `unrecorded` | A message whose sender the console cannot show. It renders as "sender not recorded", never as the operator. |

If both an extracted reference and `--from` apply, the extracted identity is displayed and the `--from` name is kept beside it as `declaredName`.

`--from-session <id>` names the session the message comes from, by its id at its own vendor (at most 128 characters, no control characters, else `refused`). It is self-reported and is a navigation target, never authority. When the sender is `extracted`, the id the console recorded for the sender is stored instead of the declared one.

An agent calling the verbs from inside a console session gets `extracted` for free, with no flags. Pass `--from` when the caller has no session reference (a script, a CI job) and you want it named in the chat.

The chat draws every injected message as coming from its sender, with the initiator, context note and sender kind as its label, never as the local user. For tools that read sessions, every message is also published in a per-message sender record; see "Integrating other tools" in [architecture.md](./architecture.md#integrating-other-tools).

## Named-agent sessions and tools

A session that runs a named agent is launched like `claude --agent <name>`. The console passes no tool list of its own. The agent's tools are whatever Claude Code's agent option gives it, the same as when you run the agent from the CLI. **Codex** sessions have no named agents.

## External triggers (file drop)

Writers that cannot run the CLI can drop a JSON file into `~/.clagentic/console/external-triggers/` to open a session or inject a message. The file drop takes a session id only (no `--to`, `--reply` or session names). Its schema, retry rules and log lines are in [EXTERNAL-TRIGGERS.md](./EXTERNAL-TRIGGERS.md).

## Suggested allow rules

This is a suggestion only. Clagentic: Console never reads or writes your Claude Code settings: the installer does not touch them, and no verb adds a rule. Add entries to `permissions.allow` in your own Claude Code settings only if you want agents to run these verbs without a permission prompt:

```json
{
  "permissions": {
    "allow": [
      "Bash(clagentic-console list-sessions *)",
      "Bash(clagentic-console list-outbound *)",
      "Bash(clagentic-console send-input *)",
      "Bash(clagentic-console open-session *)",
      "Bash(clagentic-console schedule-input create *)",
      "Bash(clagentic-console schedule-input list *)",
      "Bash(clagentic-console schedule-input delete *)",
      "Bash(clagentic-console settings get *)",
      "Bash(clagentic-console settings list)"
    ]
  }
}
```

`settings set` is left out of these defaults on purpose: it changes a server-wide setting for every user and session of the daemon, so the operator grants it by adding `"Bash(clagentic-console settings set *)"` to their own rules. `settings get` and `settings list` only read.

`list-sessions`, `list-outbound` and `schedule-input list` only read. `list-outbound` returns prompt text other sessions were sent (see [list-outbound](#list-outbound)), so allow it only where an agent may see that. `send-input` and `open-session` start work in other sessions, so allow them only where you want agents to be able to do that. `schedule-input create` does too, later: the text it schedules is sent into the session you name, which can be any session of the project, so allow it only where you would allow `send-input`. `schedule-input delete` cancels a schedule, including one a person made in the browser.

An allowed `send-input` or `open-session` lets the calling agent start work in another session, and that session may run with broader tool permissions than the caller (a different named agent, or a plain session). The rules therefore let an agent act at the target session's level. Allow them only for agents you trust to do that.

Migration: the 1.10.x installer added the `list-sessions` rule to the Claude Code settings of the installing account. Later releases stop doing so. A rule already added is left in place and is yours to keep or remove.

Passing long or multi-line prompt text inline in a Bash argument can still trigger Claude Code's own safety prompt, whatever the allow rules say. `open-session`, `send-input` and `schedule-input create` all take `--prompt-file <path>`, so put long text in a file and name it:

```bash
clagentic-console send-input --to reviewer@my-project --prompt-file message.txt
```

### Prompt text from a file

The text is always read on the caller's side, before the request reaches the daemon, so a relative path is relative to the caller's working directory. Three forms deliver a file's text instead of a path:

- `--prompt-file <path>`: the file's text, with one trailing newline removed. An unreadable file exits 1 with `Cannot read --prompt-file <path>: <reason>` and nothing is sent.
- `--prompt @<path>`: when the whole value is one token that starts with `@`, has no whitespace and names an existing regular file, that file's text is sent, the same as `--prompt-file`. A file that exists but cannot be read exits 1 with `Cannot read --prompt @<path>: <reason>`.
- `--prompt -`: the text from stdin, with one trailing newline removed.

Any other `--prompt` value is sent exactly as given, including an `@` token that names no existing file and a longer text that merely starts with `@<path>`. To send the literal text `@notes.txt` when a file of that name exists, give it on stdin with `--prompt -`.

## Keeping this guide current

Every pull request that adds or changes an agent-facing feature updates this guide, and the [call shapes page](./AGENT-CALL-SHAPES.md), in the same change: a new verb, flag, address form, result code, sender field or session behaviour that agents can see. The pull request checklist in [CONTRIBUTING.md](../../CONTRIBUTING.md) records the rule.
