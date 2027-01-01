# Agent features

Some things an agent can do are switched on or off when it starts, and differ between the agent on the command line and a session the console starts. Clagentic: Console lists them as **agent features**, in Settings, Model, for the server and for each project.

## Contents

- [The features](#the-features)
- [Who decides](#who-decides)
- [Where a feature is not turned on](#where-a-feature-is-not-turned-on)
- [claude.ai artifacts](#claudeai-artifacts)
- [Adding a feature](#adding-a-feature)

## The features

| Feature | Agent | Default |
|---|---|---|
| claude.ai artifacts | Claude Code | On |

An agent that declares none has no rows, and with no such agent the heading is not shown.

## Who decides

In this order:

1. **You, in the environment.** If the environment Claude would be handed already names one of a feature's variables, with any value, whether it comes from the daemon, from the Linux account or from Settings, Environment, the console adds and changes nothing for that feature, also where its own setting says otherwise.
2. The project's choice (**On** or **Off**; **As the server** is no choice).
3. The server's choice.
4. The feature's default.

Only an administrator can change the server's choice; the project's also the project's owner. A choice is stored in `daemon.json` only where somebody made one, as `agentFeatures.<agent>.<feature>`, at the top level for the server and on the project's entry. It holds from the next start of an agent: a running Claude process keeps the environment it started with.

Choosing On only stops the console from holding the feature back. What your own Claude settings or your organization turn off stays off. The console adds no approval rule: a feature's tools ask for permission like any other tool.

A worktree has no choice of its own: it takes its project's, and a change made in the worktree's settings is the project's.

With a Linux account for each person, the account's own environment and Claude settings file decide. The daemon hands over only on or off, and nothing of its own login.

## Where a feature is not turned on

- The coder and judge sessions of a loop. They run like `claude -p`, with nobody there. A loop's crafting session is a person's session and has the features.
- The console's own queries that are no session: the list of models, and a rewind of a session with no running agent.

## claude.ai artifacts

Claude can read, publish and change pages on claude.ai with your Claude login. A plain interactive `claude` does this on its own. In the Agent SDK, which the console uses, Anthropic has [artifacts](https://code.claude.com/docs/en/artifacts) off by default and documents no switch that turns them on.

| Setting | What Claude is handed |
|---|---|
| On | `CLAUDE_CODE_ARTIFACT=1` |
| Off | `CLAUDE_CODE_DISABLE_ARTIFACT=1` |

**`CLAUDE_CODE_ARTIFACT` is not documented by Anthropic.** It was tried with Claude Code 2.1.356 and 2.1.358 and Agent SDK 0.3.353. Where it does nothing, a session starts as it did before.

**On another login nothing is turned on.** With `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or a switch for Amazon Bedrock, Google Vertex AI or Microsoft Foundry set, in the environment or in the `env` block of your Claude settings file, the environment is left as it was. Off still adds the off variable.

**What stays off.** `enableArtifact: false` in Claude's settings, a deny rule on `Artifact`, `CLAUDE_CODE_DISABLE_ARTIFACT` and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` each turn artifacts off whatever the console sets.

**Cost.** About 8,000 tokens in each session, as on the command line. That holds when the artifact server has connected before the first request. If the first request leaves before that, the session carries up to about 22,000 tokens from the second request on. Setting `MCP_CONNECTION_NONBLOCKING=0` makes Claude wait for the server; the console does not set it.

**Approval.** "Allow for session" on the built-in tools `Artifact`, `ArtifactComments` and `ArtifactData` holds for one action. An `ArtifactComments` or `ArtifactData` call that names no action is asked about each time. See [PERMISSION-SETTINGS.md](PERMISSION-SETTINGS.md#what-an-allow-for-session-answer-covers). The tools `mcp__claude-artifacts__*` are granted each by its name.

## Adding a feature

An agent's registry descriptor declares `optionalFeatures`, one entry each:

| Field | Meaning |
|---|---|
| `id` | The key of the stored choice. Letters, digits, `-` and `_` |
| `label` | The row's name |
| `description` | One sentence of what it is and what it costs |
| `defaultOn` | What holds where nobody chose |
| `variables(env, on)` | The variables to add to the environment `env` |

Claude's list is `lib/yoke/adapters/claude-features.js`. One more entry there is a whole new feature: the row, the stored choice, the messages and the start follow from the list. An agent whose start does not yet read its list also needs that call in its adapter.
