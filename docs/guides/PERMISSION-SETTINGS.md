# Permission settings

Clagentic: Console has a small set of permission settings a person can change. Each has a documented default, and every default equals the behaviour before the setting existed, so nothing changes until someone changes one.

The console never adds or removes what an agent may do: an agent brings its own permissions and the console works with them. These settings only decide when the console asks you, and which mode a session starts in.

## Contents

- [The settings at a glance](#the-settings-at-a-glance)
- [Auto-approve read-only tools](#auto-approve-read-only-tools)
- [Approve tools automatically during this loop](#approve-tools-automatically-during-this-loop)
- [Mode for sessions opened by the CLI or a trigger](#mode-for-sessions-opened-by-the-cli-or-a-trigger)
- [Origin of turns sent by the CLI or a trigger](#origin-of-turns-sent-by-the-cli-or-a-trigger)
- [Who decides the mode](#who-decides-the-mode)
- [A session keeps its own mode](#a-session-keeps-its-own-mode)
- [Changing a default mode](#changing-a-default-mode)
- [What an "Allow for session" answer covers](#what-an-allow-for-session-answer-covers)
- [A loop that turns hooks off](#a-loop-that-turns-hooks-off)
- [The browser extension adds tools](#the-browser-extension-adds-tools)
- [What is not changed by these settings](#what-is-not-changed-by-these-settings)

## The settings at a glance

| Setting | Where | Default | Who may change it |
|---|---|---|---|
| Auto-approve read-only tools | Server settings, Security | On | An admin. In single-user mode, the authenticated connection. |
| Approve tools automatically during this loop | Each loop and scheduled task (the loop preview, the task's settings, the schedule form) | On | Anyone who can edit the loop or schedule. |
| Mode for sessions opened by the CLI or a trigger | Server settings, Security | Accept edits | An admin. In single-user mode, the authenticated connection. |
| `--permission-mode` on `open-session` | The CLI and the daemon IPC request | Not given: the setting above applies | The caller of that one `open-session`. |
| Origin of turns sent by the CLI or a trigger | Server settings, Security | Scheduled trigger | An admin. In single-user mode, the authenticated connection. |
| Apply to running sessions | The default-mode picker in Server settings and Project settings | Off, for each change | Whoever may change that default. |

The first, third and fifth rows are stored with the other server settings in `daemon.json` as `autoApproveReadOnly`, `openedSessionMode` and `triggerTurnOrigin`. A value equal to its default is not written. They are read at the moment they apply, so a change needs no restart. `triggerTurnOrigin` can also be set from the command line with `clagentic-console settings set triggerTurnOrigin <scheduled-trigger|peer>`; the value is checked against the same two choices and connected pages are told the new settings.

## Auto-approve read-only tools

**On (the default).** These run without a prompt:

- the read-only built-in tools: `Read`, `Glob`, `Grep`, `WebFetch`, `WebSearch`;
- Bash commands on the console's read-only list (`lib/bash-auto-approve.js`), such as `ls`, `cat`, `grep` and `git status`, in forms that cannot write, run another program or hang. `sleep` is not on the list: it can wait forever, so it asks;
- the browser tools `browser_watch_tab` and `browser_unwatch_tab` from the console's own browser server;
- the tools of the MCP servers you enabled in project settings. A browser's server that stands in for one of the host's is always asked about.

**Off.** Every item above goes to the normal permission prompt instead, for Claude and Codex sessions alike. Nothing else changes: a call that is already auto-approved by the session's mode, by an "Allow for session" answer you gave, or by your own allow rules still is, and an ask that one of your own ask rules forces is still a prompt either way.

Only an administrator can change it. A non-admin's request is refused with a message.

## Approve tools automatically during this loop

Loop and scheduled-task runs have nobody at the keyboard. By default they approve every tool call.

**On (the default, and what a loop does when its record never had the field).** The loop runs every tool without asking.

**Off.** The console then approves none of the loop's calls by itself, except those on the read-only list (if "Auto-approve read-only tools" is on). Whether another call asks first depends on the agent and on the mode its sessions run in. A prompt in a run nobody is watching waits for an answer.

A Claude loop whose settings name no mode starts its sessions in Accept edits, so Claude Code changes files and runs some file commands, such as `touch`, without a question, and the rest asks. To be asked before those too, choose the Mode **Default** for the loop, in the loop preview before the start or on the Model tab of the task in the scheduler. Press it also when it is already marked: it is marked too while no mode is stored. A choice made in the preview is saved when the loop is started from that page, and your own Claude settings, allow rules included, still apply.

For a Codex loop the Mode is not passed to Codex. The approval policy and sandbox of its session decide which calls Codex asks about (built in: `on-request` and `workspace-write`).

The setting is stored on the loop's own record (`approveToolsAutomatically`), so a one-off loop, a recurring schedule and a re-run each keep their own. It is shown and edited in three places: the loop preview before a loop starts, the Model tab of a task in the scheduler, and the schedule form. A loop's `LOOP.json` settings do not carry it. Starting a prepared loop from its preview, or from its bar once the preview has been open, stores the switch as the preview shows it, which is on until turned off there. So turn it off in the preview for such a start; **Run now** on the task takes what is stored.

Either way the loop stays autonomous in two respects this setting does not touch: a question to you (`AskUserQuestion`) and entering plan mode are denied, and an MCP server's request for input is rejected.

## Mode for sessions opened by the CLI or a trigger

A session opened by `clagentic-console open-session` (or the daemon request behind it) or by a trigger file starts in this mode. The default is **Accept edits**.

The mode a session starts in is, in order:

1. the `--permission-mode <mode>` of that one `open-session` call;
2. the server setting;
3. Accept edits.

The mode names are the console's: `default`, `plan`, `acceptEdits`, `dontAsk` and `auto`. `dontAsk` and `auto` are only for an agent that declares them (Claude does; Codex does not). Every value goes through the console's one mode check for the agent the session will run on:

- A `--permission-mode` that fails the check makes the `open-session` call fail with `result: "refused"` and a reason, and no session is created.
- A stored server setting that fails it (an agent that cannot run the mode, or a setting edited by hand) is not used: the session opens in Accept edits and the daemon logs why.
- `bypassPermissions` is refused everywhere: the console has no setting, flag or file key that turns it on. What this covers for Claude's own settings files is said under [Who decides the mode](#who-decides-the-mode). The old `--dangerously-skip-permissions` flag was removed and now exits with a message saying so; a `dangerouslySkipPermissions` key left in `daemon.json` by an older release is ignored and dropped the next time the console rewrites the file.

A trigger file cannot name a mode; it takes the server setting.

Example:

```bash
clagentic-console open-session --project my-project --agent <agent> \
  --permission-mode plan \
  --prompt "Review the open change and propose fixes. Do not edit files."
```

An admin changes the server setting in Server settings, Security. The session keeps the mode it opened in (see below); changing the setting does not move sessions already open.

## Origin of turns sent by the CLI or a trigger

Every turn the console delivers to a Claude session names where it came from. For a turn from `clagentic-console open-session`, `clagentic-console send-input` or a trigger file, the console tells Claude one of two things:

- **Scheduled trigger (the default).** The turn is marked as a scheduled trigger, as before this setting existed.
- **Peer (under evaluation).** The turn is marked as sent by a peer: the name given with `--from` (else `clagentic-console`) and, when the request carried one, the sender's session id from `--from-session`. The mark never says the sender is a person typing.

Why it exists: on Claude Code 2.1.340 a subagent spawned inside a session whose turns are marked as scheduled triggers is shown a copy of those prompts ahead of its own instruction, and a general-purpose subagent can act on them. Whether the peer mark avoids that, and whether it keeps the runtime's framing that the text is not live operator input, is being checked in a real session; the default stays as it is until that is shown.

It applies to these three kinds of turn only. A turn a person types, a scheduled message (sent at its time or with Send now) and a loop iteration keep their own marks, and the console still declares every Claude process as scheduled-run capable. A value other than the two above is refused when set and read as the default when found in `daemon.json`. Only an admin can change it, in Server settings, Security; the change applies to the next turn.

## Who decides the mode

A mode you choose in the console is handed to Claude, Default included: on the mode chip, as the project's or the server's default, with `open-session --permission-mode`, or with "Apply to running sessions". It wins over a mode named in your own Claude settings and in a settings file given with `--settings`.

Where nobody chose a mode, the console hands Claude none, and Claude's own settings decide, as on the command line (`permissions.defaultMode`). The page marks the mode Claude says it runs in and says that it was not chosen here. Before the first turn, and after a restart of the console until the next one, it marks none. A loop is the exception: it sets its own mode (see above).

If Claude's own settings name `bypassPermissions` as the default mode, the console does not run the session in it. As soon as Claude reports that mode, the console first tells Claude to ask before it acts, then ends the turn and Claude's process with it; choose a mode for the session to go on. When Claude itself refuses to start because it runs as root, take the entry out. This was not tried with real Bypass permissions on a console that does not run as root. The console promises no more than this: it adds nothing to Claude's settings, and it acts on what Claude reports.

## A session keeps its own mode

Each session has its own permission mode, or none when nobody chose one. A chosen mode is saved with the session, so a resume, a reconnect and a daemon restart all bring the session back in it.

- A new session takes the project's default mode when it is created, if one was chosen, and that is saved.
- A session stored by an earlier version counts as not chosen when it says Default, and as chosen when it says any other mode. A default chosen since does not reach it. A session stored with no mode at all, from before modes were kept, takes the project's default.
- A saved mode is checked when it is read. One the server does not allow (for example `bypassPermissions` written by an older release or by hand) loads as `default`, and the daemon logs why. A mode the session's agent cannot run is replaced by `default` when the session's next turn starts.
- What you see in the mode chip, on a reconnect and after a session switch is the mode of the session you are viewing, never the project's default.
- A session with no chosen mode that is taken over or copied takes the project's default only where that is not one that approves on its own (Accept edits, Auto).

## Changing a default mode

The default-mode picker (Server settings and Project settings) sets the mode **new sessions** start in. Until somebody chooses one, none is marked and Claude's own settings decide. By default it changes nothing else: sessions that are already open keep their own mode.

Beside the picker is **Apply to running sessions**, off every time. Turn it on before you pick a mode and that one change also moves the sessions the project holds. Each session is checked for its own agent; one that cannot run the mode (Don't ask or Auto on a Codex session, say) is left as it was and the result lists it with the reason. The choice is not remembered: the next change starts with it off.

The picker offers Don't ask and Auto only when the project's default agent declares them. Whoever may change the default may use Apply: an admin or the project owner for a project default; an admin for the server default.

## What an "Allow for session" answer covers

"Allow for session" on a permission prompt stores a grant for the whole tool, not for the one call. A grant on `Bash` covers every later `Bash` call in that session, whatever the command. The grant is kept across a daemon restart and a resume.

Two kinds of tool are one name over many things, and their grants are narrower. A grant on `Skill` covers one skill. A grant on Claude's built-in artifact tools (`Artifact`, `ArtifactComments`, `ArtifactData`) covers one action: a yes to `list` is not a yes to `publish` or `delete`. An `Artifact` call that names no action publishes, and counts as `publish`. An `ArtifactComments` or `ArtifactData` call that names none can read or write, so it offers no "Allow for session" and no earlier grant answers it. The card says what the choice covers. See [Agent features](AGENT-FEATURES.md).

Where the agent sends a sentence of what a call does, the card shows it as the agent's description. It is the agent's or its tool server's text, not the console's; the whole input is under Details.

The way back is the list-and-revoke dialog for the session's grants: remove the tool there and the next call asks again. If you want to approve one command at a time, answer "Allow" rather than "Allow for session".

## A loop that turns hooks off

A loop's `LOOP.json` may carry `settings.disableAllHooks`. When it is on, the loop's agent runs with hooks off, and that is not limited to hooks the loop brought: it also turns off your own hooks, including `PreToolUse` guard hooks that block or confirm tool calls. A guard you rely on does not run for that loop's tool calls.

The console keeps the setting as the loop's author wrote it. Wherever a loop's settings are shown with `disableAllHooks` on (the Model tab of a task in the scheduler, and the loop preview), a notice says so. Nothing else changes.

## The browser extension adds tools

The console's browser tools come from the session's own person: a session, Claude or Codex, is offered them when that person has a browser with the extension connected, and they work in that browser. For Claude, which tools a session has is settled when its query starts: a browser that connects later is there from the next query, and when the browser goes, the tools stay listed and a call says that no browser is connected. For Codex the list is made when Codex asks for it. A session's person is its owner; a session without an owner has a browser only on a console with one user account. A person with several connected browsers gets the one that reported last. Connecting the extension is the opt-in: it adds those tools to that person's sessions, and there is no separate setting for it. The tool servers the extension reports are offered and shown the same way. Which of them are switched on is one setting per project. The two watch tools are on the read-only list (see "Auto-approve read-only tools"). The grants described above apply to these tools like any other.

## What is not changed by these settings

- A loop keeps its own mode source (the mode in its `LOOP.json` settings, and where none is named there, what [Approve tools automatically during this loop](#approve-tools-automatically-during-this-loop) says); the mode settings on this page do not set it.
- Answering a plan prompt changes the answering session's mode only, as before.
- Nothing here lets a session do something its agent's own permissions refuse.
