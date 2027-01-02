# Clagentic: Console 1.13, the notes in full

The short version is on the [page of the release](https://github.com/clagentic/clagentic-console/releases/tag/v1.13.1). They cover everything since 1.12.0, more than 270 pull requests: new things, things that work differently, and many fixes. Version 1.13.1 is 1.13.0 with two additions: a look at Node before an install or an update, and an install as root on a machine without a service manager, such as a container.

**On 1.12.0, do not use the Update button. It can leave you without a console:** on a slow machine it stops halfway, and then neither version works. Update in the terminal. From 1.13.0 on the button is fine.

Several of the fixes close security holes, also for a console with a single user, and more where several people use one console. So do update.

An installed update does nothing until the console has been restarted. Reload pages that were open during the update.

These notes are written for an update from 1.12.0.

## Before you update

**The console needs Node 20.19 or a later 20, or Node 22.12 or later.** The install looks at it first. On an older one nothing is changed, and it says what is needed. Package managers that do not run install steps, as pnpm and bun by default, and `--ignore-scripts`, skip this; then the console says it when it starts.

The first start after an update copies the console's files before it answers. This can take a minute, or longer on a slow disk. The terminal or the log says that it is copying.

## Do this after the update

You need this section only if one of these is true for you:

- **Several people use your console:** look through its users and invites, and remove every account, administrator and invite you do not recognise. Change shared keys that people you removed once knew. Set sessions that not everybody may read to private. Look through each project's MCP Servers panel, and switch off what you did not mean to have on.
- **Codex uses tool servers from the console's `mcp.json`:** switch the servers on for each project that needs them, in the project's MCP Servers panel. Codex now gets only the servers that are switched on, as Claude does.
- **Your team rewinds each other's sessions:** give its members the permission "Delete Sessions". It also lets them delete other people's shared sessions.
- **You have loops or schedules on a console with a Linux account per person (`osUsers`):** every existing schedule asks its person once. Until then it does not run, and the list says why.
- **You use `osUsers` and something opens sessions by itself:** name the user each session is for, with `--user <username>` on `open-session` or `"user"` in a trigger file. An open from inside a console session needs no name. Without a user nothing starts.
- **You use `osUsers` and `mcp.json`:** the console no longer offers these servers in this mode. Each person adds their own: `claude mcp add --scope user` or `codex mcp add`. Replace the keys that stand in the old file and in the files it includes.
- **You use `osUsers`:** if you do not fully trust everybody with an account on the host, change the credentials that lie on it. The log names users who share one Linux account at each start: give each their own on the user page.
- **You use `osUsers` and have projects that were added from the command line:** look at who can open their files, with `getfacl -R <project folder> | grep -E '^(default:)?user:[^:]' | cut -f1 | sort -u`. A line with `default:` is an account that gets access to new files. `getfacl` is in the package `acl`. To take access away, open the project's Project Access panel and click Private, also when it already shows as Private.

## New

- **Claude can use claude.ai artifacts.** With a claude.ai login a Claude session can read, publish and change pages on claude.ai, as Claude Code does in the terminal. The console asks before Claude publishes, changes or deletes one, unless you chose a mode that does not ask. Claude Code reads your own artifacts without asking, as in the terminal. It adds about 8,000 tokens to each session, and more when claude.ai answers slowly at the start. Switch it off in Settings under Model, for the server or for a project; a worktree follows its project. What your own Claude settings or your organization turn off stays off.
- **Activity replaces the bell, the banners and the pop-ups.** One button in the header opens a list of what needs you, what runs, what is scheduled and what is done. Only questions from an agent and a needed sign-in still interrupt.
- **Background tasks have a panel** in which you can stop each one.
- **Export a conversation as one Markdown file,** from the session menu. Read it before you pass it on: anything secret in the conversation is in it. What tools were given and returned, the agent's thinking, the work of its helpers and pictures are left out.
- **Instruction and memory files** can be read and changed in Project Settings.
- **Themes:** the console comes with Dark and Light and can follow the system. Other built-in themes are gone. To add your own, put a theme file into `~/.clagentic/console/themes/`.
- **One chat layout** replaces the two older ones. You set the chat width in Appearance.
- **Settings are in one place,** also on a phone.
- **Codex:** approval, sandbox and web search are set per session, with defaults for the server and for each project. A change holds from the next turn. Web searches, warnings and usage limits are shown. Rewinding a Codex session works with the current Codex (tried with 0.167.2).
- **Sign-in with OpenID Connect** can be switched on for a console with one user. **Administrators can unlock a user** who is locked out after too many wrong PINs.

## What works differently

### Sessions and messages

- **Stop ends Claude's work at once.** At most the one step that had already begun is finished. A message that waited comes back into your text box and is not answered. You can also stop a session while its agent is still starting.
- **A mode you choose just before a Stop is kept.** The next turn starts in it.
- **Where you chose no mode, Claude's own settings decide,** and the page shows the mode Claude names at the start.
- **Unanswered questions, permission requests and plans expire** after 30 minutes and count as declined. An administrator can change the time or switch this off.
- **Text you have not sent stays with its conversation,** over a change of session, a reload and a restart. Pictures and files are not kept. What waits in a tab behind a `!` command at the moment of this one update is not taken over: let it finish first. Drafts lie as plain text in the browser's storage for up to 30 days, also after you sign out. The page shows them only to the same account.
- **While the page changes to another session or connects again, Enter waits.** Your text stays in the text box until the page knows which session it shows.
- **A message that waits for the running turn is still shown after a reload.** Text that could not be given to the agent comes back into your text box.
- **When a message cannot start a turn, whoever sent it is told why,** also `send-input`, `open-session` and trigger files. A scheduled text that finds no room waits and is tried again.
- **A title set with `/rename` or by a hook is shown and kept.** One given in a terminal appears after the session's next turn in the console.
- **When Claude no longer has a session's conversation, the page says so** and puts your message back. If your message starts such a session anew, what you had sent before goes along as text.
- **A fork, and a plan approved with a cleared context, keep the settings of their session.** What you had allowed for the session is not taken along.
- **Ending a session ends its work** and cancels its automatic resume after a rate limit. What you scheduled yourself stays.
- **A permission question says what the call does** where the agent gives a sentence for it, and names the kind of agent that asks.
- **Two ways of losing a conversation's record are closed.** Since 1.7.0, attaching a browser tab in a long conversation could delete the older part of the console's record of it. After a missing sign-in, part or, rarely, all of it could be lost. What is already gone does not come back.

### Loops and schedules

- A new loop gets a folder of its own. A new loop, or a start, is refused while another one runs in the same project, and the form keeps your text.
- Discarding a prepared loop removes that loop only. Changing a task leaves the schedules other people made of it with them, and the page names those people before you save.
- After a restart a loop goes on with the iteration it was in as soon as somebody opens its project. Until then that project's schedules do not run.
- A schedule that cannot be used is set aside, and the others go on. The log names its line in the file. Stop the console before you change that file.
- A scheduled input names who made it. In the output of `schedule-input create` and `schedule-input list` the field `author` is now called `onBehalfOf`.

### Projects, files and tools

- **Creating a project refuses a folder that already exists.** To use an existing folder, add it as a project.
- **A project whose path is too close to another one's is refused.** Paths that differ only in characters such as a hyphen, an underscore or a dot count as the same name. Two such projects that you already have both stay, and the log names them.
- **A project or worktree with a path that is too long is left out,** and the log names it. The console starts all the same.
- **Tool servers can be switched on in a worktree too.** The panel lists every server of the host and says when one does not run.
- **Installing a skill puts exactly the commit in place that the page showed you, or nothing.** You see the commit, the files and the whole `SKILL.md` first. It works with public repositories on github.com. The Skills page no longer shows a marketplace audit as passed, because skills.sh does not say which version was checked.
- **Links to other sites open in a new tab.** HTML written by hand in Markdown loses its styles and anchors.

### The console itself

- **Installing an update does not change the console that is running.** You choose when to restart. While the console stops or restarts it says so, and open pages stay and connect again.
- **Fonts, emoji, icons and scripts come from the console itself.** The page looks the same without internet access. The download grows by about 12 MB. Avatars, and weather and place on the home page, still ask outside services.
- **A console that made its own certificate with mkcert offers its CA certificate for download again.** Compare the SHA-256 fingerprint before you trust it. `--local-cert` is still accepted and has no effect.
- **If the file with the settings for external sign-in cannot be read,** nobody can sign in until it is repaired, also not with a PIN. Who is signed in stays signed in. The log names the file.
- **A sign-out that does not go through says so,** so that you can try again.

### Consoles with several users

- **A change of somebody's rights takes effect at once.** Their open pages close, and running turns, terminals and loops that need the lost right end. Nothing is deleted. Schedules stay, do not run, and say why. The page asks before you take something away.
- **A session belongs to its person.** Opening a session that belongs to nobody does not make it yours; who writes into one is asked first whether to take it over, and it is private afterwards. A fork belongs to the person who makes it. A session whose owner has no access to the project takes no new turn from anybody.
- **A message the console could not send comes back in its own session,** also when you have opened a direct message meanwhile.
- **A shared session can be rewound** by its owner, by an administrator and by whoever has the permission "Delete Sessions".
- **Loops and schedules have a person.** Removing or renaming one is for that person, the project's owner and administrators. Preparing, previewing and cancelling a loop needs the permission for scheduled tasks.
- **A scheduled text belongs to its author.** It is not sent when its author has lost access to the session.
- **A session uses only its own person's connected browser.** A browser tab you added before the update has to be added again.
- **Typing in a shared session stays with the person who types.** Whether you share your cursor and marked text is a switch in Settings, under Chat, and follows you to every device.
- **Conversations made in a terminal** are listed and imported by administrators only, unless each person has a Linux account.
- **Switching a tool server on or off** for a project needs the permission "Project Settings".
- **A reset or changed PIN signs the person out everywhere else. An invite counts only while the person who made it is an administrator.**
- **Adding a folder in which other people have worked** is for administrators only.

### Consoles with a Linux account per person (`osUsers`)

**A Linux account per person does not yet keep people apart who do not trust each other.** Use this mode with people you trust.

- **Everything of a person runs as that person:** Git, loops, Codex, Clagentic: Lite, and the reading of instructions, skills, agents and settings. In a shared project everybody but the folder's owner has to trust the folder once for Git; the console shows the command. A file that person may not read is not used. `setpriv` is needed on the host for accounts with additional groups.
- **A new user gets a new Linux account,** with a number added if the name is taken, and access only to projects that are open to it. Before you change somebody's Linux account, take them off their projects.
- **Files in a project are shared by whoever owns them.** Files of root, or of an account without access, stay closed for people who are added later. The log names them, and `chown` to the project's owner shares them.
- **The page says when file access did not follow a change,** for whom and why. Before you remove a project, it names who can still open the files. Removing the project does not take that access away.
- **Handing a project over changes who has access in the console.** Files of the former owner's Linux account stay theirs. To hand those over too, run `chown -R --from=<old account> <new account>: <project folder>` on the host.
- **Loop folders made by an earlier version** belong to the console's account. Hand them over to the person before they save or cancel such a loop.
- **Terminal conversations** are imported by the person in whose account they were made, and are private until that person shares them. A conversation made under the console's own account can only be continued in the terminal.
- **A session is forked only by its owner. The sessions of a loop are private to its person.**
- **Links and worktrees:** a worktree outside its project's folder is no longer shown, and stays in the repository. A link in the path of a project is followed only where nobody else could have changed it; otherwise add the project by its real path. A repository's folder and its `.git` have to belong to the same account.
- **The console closes its own files to other accounts before the first agent of a person starts.** If one of them cannot be closed, the agent does not start, and the log names the file.
- **An older conversation** cannot be continued by the person if their home has no hard links or the conversation takes more than 10 seconds to copy. The original stays unchanged.
- **Pictures sent to Codex do not reach it yet in this mode.** The page does not say so.

## Known faults

### Loops and schedules

**A rate limit uses up a loop's rounds within seconds, and when the limit is over every one of its sessions is sent "continue" at once, in the same folder.** If a loop meets a limit, stop it while it still runs; one press takes all of these away. If it has already ended, open each of its sessions and cancel the scheduled "continue" above the message field before the limit resets.

**When one round of a loop takes longer than ten minutes, the next one starts beside it,** in the same folder, also while the first waits for your answer. If you then stop the loop, the first one can go on. Give a loop tasks that are done in less time, and look after a loop that asks.

**With "Approve tools automatically" switched off, a loop still changes files without asking.** Claude Code then also runs some file commands, such as `touch`, without a question. Other commands ask. To have a Claude loop ask before those too, choose Default under Mode in the loop's preview, or on the Model tab of the task, also when Default is already marked.

**Starting a prepared loop can switch "Approve tools automatically" on again, and a new schedule approves every tool, also when its task is set to ask.** A start from the preview uses the switch as the preview shows it, and there it is on until you switch it off. A schedule has a switch of its own, which is on: open Interval in its form.

**A prepared loop that repeats runs at its times, also before you have pressed Start,** with its tools approved, and one on the calendar can run while its text is still being written. If you do not want it to run yet, click it in the calendar and press Pause until you start it. After you discard such a loop, remove its schedule under Scheduled Tasks too.

**Deleting a task or a loop does not delete its schedules.** They go on running its text. Delete them in the calendar too.

**A repeating schedule does not wait for the date you choose for it.** It starts at its next time after you save it. A schedule set to end after more than 20 runs does not end by itself, and neither does a daily limit of more than 20 runs. Pause or delete the schedule instead.

**Deleting single events of a repeating schedule does not work.** "This event only" leaves the runs in place. "This and following events" ends the whole schedule. To leave out a day, pause the schedule before it and switch it on again afterwards.

**Saving the form of a schedule can change its repetition.** "Every 3 days" becomes once a month, "every 2 months" becomes once a year, "every 2 weeks" runs every week, and the end is dropped, also when you only change the title. Saving also switches a paused schedule on again. If you open Repeat and change nothing in it, the schedule runs once. Look at the repetition and the end before you save, and set them again.

**If the console restarts while a loop is running, that loop and the schedules of its project wait until somebody opens the project.** The page can show such a schedule as run. After a restart, open each project in which a loop was running. A schedule with "Skip if previous run still active" switched off then makes all the runs it missed, one after the other.

**What you are typing into a loop's prompt or judge file is lost when that loop's files are saved by somebody else, or by you in another tab, and also when a schedule of the project runs or is changed.** Keep a copy of a longer text until you have saved it.

**When another loop runs while a prepared one waits for its start, the bar of the prepared one does not come back.** Open Scheduled Tasks, press Show Ralph, and start it with Run now.

**A loop without a judge that has finished is reported as "ended with error".** Open its last session to read what the agent answered.

**The Save button of a new schedule can lie below the edge of the window.** Put the loop on a higher row of the calendar and type the date. Then check the day of the week under Repeat.

### Sessions and messages

**While Claude answers a message that waited for the turn before, the page shows no Stop button and no sign that Claude is working.** Wait for the answer, or end the session if it must not go on.

**A message is lost if somebody else deletes its session, or makes it private, while it is under way.** The page says only that it could not find the session.

**After you approve a plan without accepting edits, the page goes on showing Plan** while Claude works, and refuses `!` commands. Choose the mode yourself.

**If Claude's own settings name Bypass permissions and the console runs as root, no Claude session starts.** Take `permissions.defaultMode` out of `~/.claude/settings.json` and restart the console.

**In a project with both Claude and Codex sessions, an older Claude session can start with Claude's own default model** instead of the project's saved one after you have opened a Codex session. The model button does not show it. Choose the model in the session itself and it stays.

## Before you delete old files

Earlier versions moved the console's data into `~/.clagentic/console/` and said that the old files could be cleaned up. A folder that existed in both places had not been copied. This version names, at each start, the files that are only in the old place, and shows the command that brings them over. Delete old files only when that message no longer appears. The move was not tried on Windows or macOS.

## Update

```
npm install -g @clagentic/console@latest
clagentic-console --restart
```

If the Update button of 1.12.0 has left you without a console, the page of the release has the lines that bring it back.

This also restarts a console that still runs 1.12.0, with or without the installed service. If the restart is refused, use `clagentic-console --shutdown` and start the console again. For beta versions use `@clagentic/console@beta`.

## Going back

An older version sends scheduled texts that this version held back, as soon as it starts. It can also delete a schedule that this version has set aside. Look through the schedules, and keep a copy of the file the log names, before you go back.

Text that the console handed back to you is shown once more by 1.12.0 and is then gone. Use it or copy it first. The page opens another session than the last one, once.

The complete list of changes is in [CHANGELOG.md](https://github.com/clagentic/clagentic-console/blob/v1.13.1/CHANGELOG.md).
