# Security architecture and mode matrix

This is the up-front security design document for Clagentic: Console. It describes what the console protects today, what it shares, and who can see what, for each mode it runs in. It states the current behaviour. Where the intended state is not the current one, the section says so and names the task that tracks it.

Target reader: an operator of a small trusted team on one host, who may grow the team and needs to know where the boundaries are before they rely on them. The design goal for isolation between users is full independence. This document states where today's modes stand against that goal; for the shared-account mode the answer is "not independent", and the text says why.

## 1. Authentication as it is

There is one account system. A running daemon is always multi-user: startup migrates an older single-user install and forces multi-user mode. Accounts live in `users.json` in the console config directory, written owner-only.

- **Local account.** A username and a 6-digit PIN. The PIN is stored as a salted scrypt hash. A user created by an admin gets a generated temporary PIN and a `mustChangePin` flag. The flag is reported to the browser, which shows a change overlay; no server route refuses other requests while it is set.
- **Emailed code.** When SMTP is configured and email login is switched on, a user signs in with a one-time code sent to their address instead of a PIN. A code is valid for 10 minutes, allows 3 attempts, and one code is issued per address per minute.
- **Session cookie.** Every sign-in ends in one function that issues the session: a random token stored server-side with a 30-day lifetime, delivered as an `HttpOnly`, `SameSite=Lax` cookie. The cookie's own `Max-Age` is one year; the server-side lifetime is what ends the session. The cookie carries `Secure` when the daemon terminates TLS itself, and also when the console is behind a trusted proxy (`trustedProxy` in `daemon.json`) that reports `X-Forwarded-Proto: https`. Sign-out deletes the server-side token and clears the cookie; it does not touch an external identity provider.
- **WebSocket tickets.** A WebSocket upgrade is authenticated by the session cookie. A phone browser does not reliably attach that cookie to a script-opened socket, so an authenticated request can fetch a ticket: an opaque value bound to the user, valid for 30 seconds and single use, offered in the `Sec-WebSocket-Protocol` header. The ticket is never the session token.
- **Lockout.** Failed PIN and code attempts are counted per client address (5 failures lock the address for 15 minutes) and per username (backoff of 1 s, 5 s, 30 s, 5 min, then a lockout with no timeout). The counters are in memory. Usernames are matched without regard to letter case, so failures typed in any case count against one account. A username lockout has no timeout. An admin unlocks it from the admin user list (`POST /api/admin/users/{id}/unlock`, recorded in the audit log as `user.unlock`), the recovery reset clears the admin account's lockout, and a daemon restart clears every lockout. The address is the socket address, or the forwarded address only when `trustedProxy` is set.
- **First-time setup.** On a console with no admin, a one-time setup code (shown by the CLI) lets the first admin choose a username and PIN at `/auth/setup`. The route checks the code and nothing else.
- **Invites.** An admin creates an invite link (24 hours, single use) or emails one. `/auth/register` takes the invite code, a username and a PIN (or an email, in email-login mode) and creates a user with the `user` role. An invite may carry a target email address; registration does not compare it with what the registrant submits. A wrong setup code on `/auth/setup` or a wrong invite code on `/auth/register` counts toward the per-address limit, like a wrong PIN at sign-in.
- **Recovery.** An operator at the host can run the CLI recovery menu, which tells the daemon (over the local socket) to open a one-time recovery page at a secret path with a one-time password. The page resets the admin PIN and then closes. The password check is rate limited per address.
- **External sign-in (shipped).** See section 6.

The pre-auth request bodies (`/auth/*`, recovery, push subscribe) are read through one capped reader; the default cap is 1 MB.

## 2. Roles and permissions

Two roles: `admin` and `user`.

An admin has every permission and can see and change every project. A user has eight per-user permissions, set by an admin. Defaults for a new user:

| Permission | Default |
|---|---|
| Terminal | off |
| File browser | on |
| Create projects | on |
| Delete projects | off |
| Skills | on |
| Delete sessions | off |
| Scheduled tasks | off |
| Project settings | off |

When OS-level isolation is on and a user is mapped to a Linux account, that user is exempt from these permissions (the operating system is expected to do the separating).

**Project access.** A project has an owner, a visibility and an allowed-users list. A project with no visibility is private; only an explicit `public` opens it to every signed-in user. Access is granted to the owner, to listed users, and to admins. One resolver answers every access question, and an answer that cannot be given is a refusal. Authentication is proven separately from principal resolution, so a route that forgets its login check refuses.

**Session access.** A session has an owner and a visibility. New sessions default to `shared`: any user with access to the project can see and type into the session. A `private` session is visible only to its owner. A session is rewound, its conversation or its files, by its owner, by an admin who can see it, and by whoever has the Delete sessions permission and can see it; for everybody else the button is off with the reason and the server refuses. In OS-level mode a person with a Linux account has that permission, as every other. A session with no owner (opened by the local socket or a trigger file that names no user, or by a loop, outside OS-level mode) is visible only to admins through the session access rule. In OS-level mode nothing starts for such a session, whoever asks: no turn, scheduled input, fork or rewind; admins can still read it. An open by the local socket or a trigger file names the user the session belongs to, or is refused. In OS-level mode the sessions of a loop, those that write its files included, are private to the loop's person, so administrators do not see them either.

**How a session without an owner gets one.** A session's work runs as its owner, with their browser and tool servers, and in OS-level mode their Linux account. On a console with several users, opening or viewing a session without an owner makes nobody its owner, and a message written into it is not handled: nothing is recorded, saved, steered or started. The page keeps the message and asks the person whether to take the session over, saying what that means, which scheduled inputs are armed for it and whether background work in it ends; what a schedule, a trigger or the command line sends into it later runs as the new owner too. After a yes the person is the owner and the message is sent. Only a person who may read the session can take it over, so an administrator, and only while no turn runs in it; in OS-level mode only with a usable Linux account. A running turn can be stopped first. Reading, stopping and answering an open prompt need no owner. A session cannot be given to somebody else or given up. The console never restores a connection into an empty session without an owner, and the session made after a person deletes the last one is theirs. A console without users, or with a single user, asks nothing: that user becomes the owner by opening or writing.

**Changes of rights.** A change takes effect at once on what is open and running in the person's name, and a session whose owner has no access to its project takes no new turn. A reset or changed PIN ends the person's other logins and open pages. A request whose body takes time is judged again when the body is complete, so nothing is done for a person who has lost the login, the project or the permission meanwhile. While the user file cannot be read, every login is refused. An invite counts only while the person who made it exists and is an administrator. The details are in [architecture.md](./architecture.md#when-a-persons-rights-change).

**What only admins do.** User management, invites, SMTP, external sign-in settings, project ownership and visibility, the global Claude instructions, and the shared environment variables.

## 3. Mode matrix

The console runs in one of two modes. Which one is set by whether OS-level isolation (`osUsers`) is on. Columns say who can read and who can act. "Daemon account" is the operating-system account the daemon runs as; in the OS-level mode it is root.

| Asset | Shared-account mode (default) | OS-level mode (`osUsers`) |
|---|---|---|
| **Project files** | Read and write by the daemon account. Other users: through the console, limited by project access rules only. Admin: every project. | Each user's agent, terminal and file browser run as that user's Linux account; access entries on the project directory give the owner and the people with access theirs, set by the accounts that own the files (see below). The kernel enforces it, so another user's agent cannot read the files. Daemon account: all. Admin: every project in the console. |
| **Sessions and transcripts** | One store in the console config directory, for all users. Other users: per the session rule (shared by default, private on request). Admin: all projects; private sessions are not exempted by the session rule. Daemon account: all files. | Same store, same rule. A shared session's turn runs as the session owner's account and Claude login, whoever types. Nothing starts for a session with no owner. |
| **Git for a project** | Runs as the daemon account. | Runs as the Linux account of the person who asks; a folder of somebody else works once that person has trusted it. See below. |
| **Claude credentials** | One login, the daemon account's own Claude directory, used by every user's sessions. Other users with the file browser can read that directory through the plan-file preview. | Each user has their own Linux home and their own Claude login. The file browser's plan-file preview path check also admits the daemon account's Claude directory; the read itself is made as the user's account, so the operating system decides. |
| **Terminals** | Needs the Terminal permission (off by default for users). Runs as the daemon account. Another user: no access to an owned terminal. Admin: access. | Runs as the user's Linux account. Same ownership rule. |
| **Settings environment variables** | Admin-only to read and write. The saved variables are added to every runtime started afterwards, for every user. | Same: shared variables reach every user's runtime. |
| **Direct messages** | Any signed-in user can open a direct message to any other user, and adding a favourite returns the list of every user. A partner is named by a user id, and a user reads the conversations they are part of. Admin: same. | Same. |
| **Logs** | In the console config directory, closed to group and others. Other users: no access through the console. Admin: the tail of the audit log of privileged actions, through the admin API. Daemon account: all. | Same. |
| **The config directory** | Owner-only (mode 0700), holds `users.json`, tokens, sessions, direct messages, push subscriptions, logs and the local socket. Daemon account only. | One directory holds every user's data, owned by the daemon account. Other accounts may pass through it and never list it, because the programs run for them load the console's program files from a folder inside it. Every other entry is closed to group and others by its own mode. See below. |

Reading the matrix against the goal of full independence: shared-account mode separates users only by the console's own rules. They share one account, one Claude login, one file system identity and one set of logs. OS-level mode separates the files, the processes and the Claude login of one user from another, and does not separate the sessions store, direct messages, shared environment variables or the daemon account. Neither mode separates users from the host admin or the daemon account.

**The config directory in OS-level mode.** The console runs from a copy of the installed build under `releases/` in the config directory, and the agent's script and Codex's tool bridge are started from that copy as the person's account. Before the first such start, the console closes to group and others, by their own modes, every entry of the config directory except the way to `releases/`, and the files under its own names in the folder above, which is shared with other programs and is otherwise left alone. Then it grants others the right to pass through the config directory. A save of the settings keeps that right. When an entry cannot be closed, or is a link to something other accounts can reach, the right is not granted, the console log names the entry and the start fails with a message saying so; the console itself goes on. A console without OS-level mode keeps the directory owner-only.

**Project folders in OS-level mode.** The files in a project are shared by whoever owns them: the console sets access entries as the folder's owner and as each person with access, and itself only in a folder of root or of its own account that no other account can rename or replace. Files that belong to an account without access stay as they are, for example what was written with `sudo` or by a container; the log names them, and `chown` to the project's owner shares them. A project path that goes through a link in a folder other accounts may write to by an access entry gets no access: add the project by its real path. A folder of a person that a real group with other members may write to is that person's own set-up. The mode needs `useradd`, `git`, `setfacl` and `getfacl` (the `acl` package), and `setpriv` for accounts with supplementary groups. Details: [architecture](./architecture.md).

**Loops and scheduled texts.** Loop actions need the permission for scheduled tasks, and removing, renaming or deleting a loop is further limited to its person, the project's owner and administrators; a text scheduled into a session stops being sent when its author loses access to it. Details: [architecture](./architecture.md).

**Git in OS-level mode.** Git runs as the person who asks, with git's own check of who owns a folder on. In a shared project, everybody but the folder's owner trusts it once, with the command the console shows (`git config --global --add safe.directory <path>`). Trusting the folder means trusting everybody who can write in it, because git then runs what its config names as you: the members of a shared project trust each other with their accounts as far as git is used in it. A loop needs a person: it runs as whoever last started, saved or moved it, its sessions are private to them (administrators do not see them either), and its files lie in the project's folder and are read at each run, so everybody who can write in the folder can change what a loop there does. Details: [architecture](./architecture.md).

**Clagentic: Lite in OS-level mode.** Enrolling a project lets Clagentic: Lite write into the project's folder. The console starts `clagentic-lite` as the Linux account of the project's owner, or not at all. It does not start it as the daemon account for a project.

- **By itself** (the `liteAutoEnroll` setting: a project added or created, and every project at a start of the console) only for a project that is private and names no other person. A public project, one that names somebody besides its owner, or one whose access cannot be asked is left out. The log names each project left out once for each start of the console, with the reason and what its owner can do. A cloned project is met at the next start.
- **Asked in Project Settings**, by the project's owner or an administrator; it runs as the owner either way. Somebody else with the project-settings permission is told who can. In a shared project the page says before it that Clagentic: Lite writes into the project's folder with the owner's account and that other people can change this folder, and asks.
- **No owner, or an owner without a usable account:** nothing starts, and the page or the log says why. Give a project without an owner one (an administrator does that in Project Settings).
- **Which Clagentic: Lite.** The owner's own (`~/.local/bin` or `~/bin` in their home) first, then the daemon's `PATH`, each only if the owner's account can run it. An install in a home that other accounts cannot enter is not usable for them: until the owner's account can run one, their projects are not enrolled. `CLAGENTIC_LITE_HOME`, when the daemon has it, is handed on unless it names a folder of the daemon account.
- **Entries of another account.** The console changes no owner and deletes nothing. When enrolling or unenrolling fails, or leaves entries the owner's account cannot read, the page names them; the host's administrator hands them to the owner.

## 4. Trust boundaries

- **The daemon account.** It can read everything the console stores and acts for every user in shared-account mode. In OS-level mode it must be root. Anyone who can run commands as it owns the console.
- **The local socket.** The CLI talks to the daemon over a Unix socket in the console config directory. The socket is closed to group and others by its own mode from the moment it is made, whatever the umask, so the daemon account (and root) are the only ones that can connect. There is no per-command check; the socket is how the CLI opens sessions, sends input, ends sessions and enables recovery.
- **The MCP bridge.** The built-in MCP server's helper process cannot carry a login cookie. Its request is admitted by a session's credential in a header: a random value held in memory, compared in constant time, the same for as long as the daemon runs. It stands for one project and one session, and the tools listed and called are that session's. It is refused when the session is gone or, on a console with several users, when the session's owner may no longer open the project. The console hands it to Codex with the conversation (at start, resume and fork), never on a command line, in the app-server's own config or in a log. The peer address grants nothing.
- **Browser extension.** What a connection reports about its browser (tabs, extension, tool servers) is kept for that connection and its user. A session reaches only its owner's browser, a message carries only tabs its sender added and has open, and a connection is shown only its own user's tool servers and the host's.
- **The host of a request.** The setup page, the install guide, the onboarding server's redirect, invite links and external sign-in take the host from the `Host` header: a host name of letters, digits, dots, hyphens and underscores, or an IPv4 or bracketed IPv6 address, with or without a port. Without the header the links name `localhost`, and external sign-in does not start. With a header of another form the request is answered with a sentence that says so: no invite is made and no mail is sent.
- **External triggers.** A trigger file dropped in the triggers directory can open a session or send input. The directory is in the config directory and closed to group and others; the writer must be the daemon's account. A file may name the console user a new session belongs to, which gives its writer nothing the daemon's account does not have. In OS-level mode a file of the old triggers folder is brought over only when no account but the daemon's or root could have written it. Injected input is never recorded as a human turn.
- **The trusted-proxy setting.** `trustedProxy` is one boolean. When set, the console reads the forwarded client address, protocol and host from the proxy. A multi-valued forwarding header is refused rather than guessed, because one boolean cannot say which hop to trust. The WebSocket origin check compares the origin's host with the request host (or the forwarded host when `trustedProxy` is set) or an entry of `allowedOrigins`.
- **Endpoints that need no login.** The sign-in routes (`/auth/*`, including the external sign-in routes), the invite page, the recovery page while enabled, the setup and install guide pages, the push public key, the push subscribe endpoint (it stores a subscription only for a signed-in user), a liveness health check (full detail needs a login), the theme list, the CA download when a CA is configured, and the static shell assets. Everything under a project and every WebSocket needs a session or a ticket.

## 5. Tool-permission boundary and the pre-auth surface

State at the time of writing.

- **Claude.** While the admin setting `autoApproveReadOnly` is on (the default), a Bash call is approved without a prompt only when every segment of it is a command on a read-only allowlist with a per-command option allowlist. Redirection, command substitution, a leading `sudo` and environment assignments send the call to the permission prompt. The permission mode of a session opened from outside the browser is the admin setting `openedSessionMode`, `acceptEdits` by default. The admin setting `triggerTurnOrigin` (`scheduled-trigger` by default, or `peer`) chooses the origin the runtime is told for turns from `open-session`, `send-input` and trigger files; it changes no permission, only what the runtime is told about who sent the text.
- **Codex.** The default approval policy is `on-request` and the default sandbox is `workspace-write`. A session set to the `allow-all` tool policy runs with approval `never`; the sandbox stays at its setting unless a user chooses `danger-full-access` for the session. Codex is not run in OS-level mode. Approval policy, sandbox and web search are permission settings and are per session: each session holds its own values (saved with it, kept across a restart), and one session's change never reaches another session's query. A session with no value of its own takes the saved project default, then the saved server default, then the built-in one above. Admins set the server defaults and whoever may change that project's settings sets the project defaults, in Settings; a default change applies to sessions created afterwards only, never to a running or an already saved session. Choosing `danger-full-access` or approval `never` is the person's choice, for that session or as a default, and is never made by the console on its own.
- **Pre-auth.** The unauthenticated POST routes read their bodies through a capped reader (1 MB). Sign-in, setup and register attempts are rate limited by address (section 1). The external sign-in start route makes the daemon call the identity provider's discovery document; a failed lookup is cached for 10 seconds so the route cannot be used to make the daemon call the provider on every request. Each start adds a pending sign-in entry; every client address has a quota of 10 and a full quota evicts only that address's oldest entry, and the table as a whole is capped at 200. A single address cannot push out another address's sign-in, but enough distinct addresses, or many clients behind one proxy address, can still evict an in-flight sign-in. The local sign-in fallback is the recovery path. Provider responses are read under a 256 KiB byte cap enforced while reading.
- **Availability.** A fault on one client's WebSocket is logged and that socket is dropped; it does not reach the daemon's top-level handler.

## 6. Sign-on paths

**Shipped: external sign-in with OpenID Connect.** Off by default. An admin sets an issuer, a client id, a client secret and the identity allowed to sign in (the subject the provider assigns). While it is on:

- The console has exactly one user, bound to that identity. The binding is provider kind, issuer and subject; an email address is never used to match.
- Every path that adds a user or an invite is refused with a stated reason: invite links, emailed invites, registration (an invite issued earlier does not help), admin create user, and setup.
- Turning it on is refused when the console has more than one user. Nothing is removed or changed automatically.
- Sign-in is the authorization code flow with PKCE (S256), state bound to the browser by a short-lived cookie, a nonce, and provider metadata from discovery. The ID token is verified against the provider's published keys: signature, issuer, audience, expiry, issued-at, nonce. Asymmetric algorithms only.
- The result is the same session as a local sign-in, so the cookie, the phone app and the WebSocket ticket path are unchanged. Sign-out ends the console session only.
- The local PIN or emailed-code sign-in of the one user stays available as a fallback unless the admin switches it off. If the provider cannot be reached and the fallback is off, the login page says so and nobody can sign in until the provider is back or the settings file is changed on the host.
- The client secret is stored in its own owner-only file in the console config directory, outside `daemon.json`. It is never returned by the settings API, logged, or written to a session file.

The provider-neutral rules (the one-user rule, the refusals, the fallback, the identity on the user record) are separate from the OIDC step, so another provider needs only its own sign-in step and settings.

**Direction, not shipped.**

- **SAML** is not built into the console. A SAML-only organisation puts a broker that converts SAML to OpenID Connect in front, and the console speaks OpenID Connect to the broker.
- **A trusted proxy that asserts the user** is a possible second provider on the same seam, and only with a signed assertion that the console verifies. A bare username header is not acceptable.

## 7. Known limits

Each limit is stated as it is now.

| Limit | Tracked |
|---|---|
| OS-level mode: the Codex app-server would run as the daemon account with the full daemon environment, so Codex is refused in this mode. Spawns under another account also drop supplementary groups. | lr-8212d6 |
| OS-level mode: identity delivered to a session that runs as another account is not available, because the delivery directory is inside a closed folder of the config directory. | lr-fced5f |
| New sessions default to shared; any member of a project can type into a shared session, and in OS-level mode the turn runs as the owner's account and Claude login. | awaits the isolation design decision |
| Shared-account mode: a session with no owner runs as the daemon account, as every session does. In both modes it is visible only to admins, until one of them takes it over. | awaits the isolation design decision |
| One owner-only directory holds every user's sessions, direct messages, tokens, push subscriptions, logs and MCP configuration. | awaits the isolation design decision |
| Direct messages and the user list are open to every signed-in user. | awaits the isolation design decision |
| Shared environment variables reach every user's runtime. | awaits the isolation design decision |
| The file browser's plan-file preview path check admits the daemon account's Claude directory in both modes; in shared-account mode the read is made by the daemon account. | awaits the isolation design decision |
| A username lockout has no timeout and is held in memory: it ends at an admin unlock, at the recovery reset (for the admin account) or when the daemon restarts. | design limit |
| `mustChangePin` is advisory: it is shown to the client and not enforced by the server. | lr-f59a7c |
| Neither mode separates users from the daemon account or the host admin. | design limit |

## 8. Not covered yet

An isolated mode (sharing surfaces removed instead of defaulted) and one console instance per user behind a front that does sign-in are not described here. They get their own columns after the isolation design decision is made.
