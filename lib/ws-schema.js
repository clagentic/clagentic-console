/**
 * WebSocket message type registry.
 *
 * Documents every message type flowing between client and server.
 * Each entry: { direction, handler, description }
 *   direction: "c2s" (client to server), "s2c" (server to client), "both" (bidirectional)
 *   handler: file path where this message type is processed
 *   description: brief description
 *
 * This file is informational. It is not imported at runtime.
 * Use it as a reference when adding new message types.
 */

var schema = {

  // -----------------------------------------------------------------------
  // Session management
  // -----------------------------------------------------------------------
  "switch_session":           { direction: "c2s", handler: "lib/project-sessions.js", description: "Switch the active session by local ID" },
  "new_session":              { direction: "c2s", handler: "lib/project-sessions.js", description: "Create a new blank session" },
  "delete_session":           { direction: "c2s", handler: "lib/project-sessions.js", description: "Delete a session by ID; deleteVendorSession: true also deletes the agent's own session first (an agent with sessionDelete)" },
  "rename_session":           { direction: "c2s", handler: "lib/project-sessions.js", description: "Rename a session" },
  "archive_session":          { direction: "c2s", handler: "lib/project-sessions.js", description: "Archive a session: the agent's own archive runs first and must succeed, then the console hides the session in its Archived section" },
  "unarchive_session":        { direction: "c2s", handler: "lib/project-sessions.js", description: "Restore an archived session to the main list (the agent's own unarchive runs first)" },
  "set_session_bookmark":     { direction: "c2s", handler: "lib/project-sessions-flags.js", description: "Bookmark or unbookmark a session in the sidebar" },
  "set_session_keep_alive":   { direction: "c2s", handler: "lib/project-sessions-flags.js", description: "Pin or unpin a session so the idle reaper does not end it (memory pressure still can)" },
  "reorder_session_bookmarks": { direction: "c2s", handler: "lib/project-sessions-flags.js", description: "Reorder favorited sessions within the favorites area" },
  "bulk_delete_sessions":    { direction: "c2s", handler: "lib/project-sessions.js", description: "Delete a group of sessions at once" },
  "mark_cross_project_read": { direction: "c2s", handler: "lib/project-sessions.js", description: "Clear the cross-project unread badge for a project slug without switching to it (lr-13c047)" },
  "resume_session":           { direction: "c2s", handler: "lib/project-sessions.js", description: "Resume a CLI session by its CLI session ID. An id the console has no record of is an import, which on a console with several users and no Linux account per person only an administrator may do" },
  "set_session_visibility":   { direction: "c2s", handler: "lib/project-sessions-flags.js", description: "Show or hide a session in the sidebar" },
  "search_sessions":          { direction: "c2s", handler: "lib/project-sessions.js", description: "Search session titles" },
  "search_session_content":   { direction: "c2s", handler: "lib/project-sessions.js", description: "Full-text search within a session" },
  "list_cli_sessions":        { direction: "c2s", handler: "lib/project-sessions.js", description: "List active CLI sessions available for resume. On a console with several users and no Linux account per person only an administrator gets the list; anyone else gets an error with the reason" },
  "load_more_history":        { direction: "c2s", handler: "lib/project-sessions.js", description: "Request older history entries for the current session" },
  "fork_session":             { direction: "c2s", handler: "lib/project-sessions.js", description: "Fork a session from a given message UUID" },
  "input_sync":               { direction: "both", handler: "lib/public/modules/app-messages.js", description: "Sync the current input field text to other clients: the client sends it, lib/project-sessions-presence.js relays it to the same person's other clients on the session, app-messages.js applies it" },

  // lr-66c118: session_list items carry isProcessing/unread/ownerId — the
  // exact fields lib/public/modules/activity-state.js's sessionActivity()
  // derives every render surface's dot from. No new wire message type was
  // added for "activity"; it is data already on this existing message.
  "session_list":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Full list of sessions for the sidebar" },
  "session_switched":         { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Confirmation that active session changed; carries mode and modeChosen (both always; mode null where none is known), vendor and vendorSource (present, default-bound, error or absent), and needsOwner (the session belongs to nobody and writing into it asks first). Sent with redraw:true to the other pages on a session after a rewind of its conversation: the page keeps its home view, attachments and focus" },
  "session_identity":         { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Who is acting in a session, to pages that may open it: {id, actor: {actor, onBehalfOf, via, cut, origin, provider, grade} or null to take it back}" },
  "session_id":               { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "CLI session ID assigned to the current session" },
  "session_presence":         { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Which users are present in which sessions" },
  "session_io":               { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Notify that a session has new output activity" },
  "session_unread":           { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Unread message count for a session" },
  "search_results":           { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Session title search results" },
  "search_content_results":   { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Full-text content search results" },
  "cli_session_list":         { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "List of resumable CLI sessions" },
  "fork_complete":            { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Fork succeeded, includes new session ID" },

  // -----------------------------------------------------------------------
  // History replay
  // -----------------------------------------------------------------------
  "history_meta":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Metadata about history replay (total count, starting index)" },
  "history_prepend":          { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Batch of older history entries prepended to timeline" },
  "history_done":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "History replay finished, includes last usage stats" },

  // -----------------------------------------------------------------------
  // Chat / streaming
  // -----------------------------------------------------------------------
  "message":                  { direction: "c2s", handler: "lib/project-user-message.js", description: "Send a user chat message. sendNow:true delivers it into the running turn when the agent can steer; otherwise it is queued as usual. messageId (a uuid minted by the page) is the message uuid at the agent and names it on message_delivered and cancel_queued_message. askFirst:true is sent for a session that belongs to nobody: the message is never carried out, and is answered with session_unowned, or session_has_owner when it has an owner by then. sendId (minted by the page for every message) is named by the session_unowned that answers the message, so that the page gives back exactly that one" },
  "message_delivered":        { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "The agent took a chat message into the turn: {messageId}. The page turns the queued item it drew for that id into the normal user message, once. Also sent at once for a message that was not held as queued (the turn had ended, or the agent cannot withdraw a queued message)" },
  "cancel_queued_message":    { direction: "c2s", handler: "lib/project-user-message.js", description: "Withdraw a chat message the page drew as queued: {messageId, wantsText?}. wantsText is a boolean, true for Edit and take-back (the page wants the text back in its composer), false or absent for a plain Cancel; any other value counts as false. Only when it is true and the answer is cancelled does the server keep the text, like a dropped hand-back, until queued_message_ack. Answered with queued_message_cancelled" },
  "queued_message_cancelled": { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "The outcome for a queued chat message: {messageId, result}. cancelled: the agent dropped it and it is never delivered; the reply carries {text, pastes, imageCount} so the page can hand the message back even when it no longer holds its queued item. already_delivered: the server no longer tracks the message, because the agent took it in (message_delivered follows, or came first), it was cancelled before, or the id is unknown; no message_delivered follows in the last two cases. Nothing is handed back, so nothing is lost or doubled. pending: the agent did not drop it from its queue and cannot say whether it runs (a coalesced batch member, a held-back message); it stays queued and ends as message_delivered, or as dropped with its text when the agent never takes it. unsupported: the agent cannot withdraw it. error: the agent did not answer (message says why). dropped: the agent will not run the message: its query was closed before it took it, or a cancel answered pending and no turn took it in (a turn ending with a message merely waiting is not a drop: the agent runs it as its next turn); carries {text, pastes, imageCount, cause} (cause: closed, the query closed; send_now_missed, Send now interrupted the turn and the agent's receipt did not list the message as kept; not_taken, the idle grace timer settled it after a cancel the agent answered false to, with no turn running and no frame having named it; restart, the daemon restarted while it waited; conversation_gone, the agent no longer has the session's conversation: also carries images [{mediaType, url}] of the stored images, which the page attaches again beside what was typed since) and the page hands the text back. The text belongs to the person who wrote it, or who withdrew it with wantsText: the dropped reply, live and on a show, goes to that person's pages (and to a page without a user, on a console without users), and another person's page on the session gets cancelled without text for the live one and nothing on a show. A dropped reply is kept by the server, with the session, until a page acknowledges it with queued_message_ack, and is sent again each time a page shows the session before then (so a socket that closes before the frame or the ack arrives loses nothing): a page restores a messageId to its composer at most once, acknowledges every copy it receives, and never sends the text to the agent. Every reply that carries text also carries sessionId, the id of the session the text belongs to (the id the page uses for the session it shows), on the live dropped reply, the replay on a show and the cancelled reply: the page restores and acknowledges it only while that session is shown, and otherwise ignores it whole (the server keeps the record and sends it again on that session's next show). A cancelled answer to a cancel_queued_message is sent without text unless wantsText is true. A cancelled answer to a cancel_queued_message with wantsText true is kept the same way and, on a later show, is sent as a dropped reply with cause cancelled (the message was withdrawn); the requesting page restores the text from the cancelled reply and acknowledges it. A plain Cancel keeps nothing. pending can also arrive unasked: a cancel of another message may have dropped this one too (it shares the dropped batch), and the page disables its controls. cancelled also goes, without text, to the other pages on the session when one page withdraws the message: a page that drew the item drops it, one that did not changes nothing" },
  "queued_message_tracked":   { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "A chat message the agent has not taken in yet, sent after a session is shown (a reload, a second tab): {messageId, text, pastes, imageCount, unconfirmed, sendNow?}. The page draws it as queued again with its controls, or, when sendNow is true (Send now was pressed on it), as sending with no controls and never as queued; message_delivered or queued_message_cancelled then ends it. A page that already holds an item for the id ignores it" },
  "send_now_queued_message":  { direction: "c2s", handler: "lib/project-user-message.js", description: "Send now on a chat message the page drew as queued (already pushed to the agent): {messageId}. The server interrupts the running turn with the agent's queue kept, so the message runs as the next input at once; nothing is pushed again. Answered with queued_message_send_now" },
  "queued_message_send_now":  { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "The outcome of Send now on a queued chat message: {messageId, result}. requested: the turn was interrupted and the agent still holds the message (or sent no receipt to say otherwise); the page draws the item as sending, with no queued label or controls, and message_delivered ends it. Also sent, unasked, to the other pages on the session. already_delivered: the server no longer tracks the message (taken, cancelled, unknown); nothing was interrupted. no_turn: no turn runs, or the message was pushed into a query that is no longer the session's live one; nothing was interrupted and the item stays as it was. missed: the interrupt receipt did not list the message, so it was not kept; it is handed back through queued_message_cancelled (dropped, cause send_now_missed, with its text) and never pushed again. unsupported: the agent cannot interrupt. error: the agent did not answer (message says why); the item is drawn as queued again; the same error is also sent, unasked, to the other pages on the session, so a page that was shown while the interrupt was in flight and drew the item as sending draws it as queued again" },
  "take_over_session":        { direction: "c2s", handler: "lib/project-user-message.js", description: "Take over the session on screen, which has no owner: {localId, scheduled: [id, ...], background}, the ids of the scheduled inputs the question named and whether it named background work. The session is then private, and holds no 'Allow for session' or loop approval from before, and no mode or Codex access looser than a new session's. Answered with session_has_owner, with session_unowned again when a turn runs, other inputs are armed or there is background work the question did not name, or with session_takeover_refused" },
  "session_unowned":          { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "The session on screen belongs to nobody and a message into it was not handled: {localId, sendId, processing, stoppable, background, account, scheduled, settingsFile, allowRules}. settingsFile: the settings file that stays, or null, allowRules whether it allows anything; stoppable: the session's stop ends that turn (not one the agent started itself); processing: a turn runs, one the agent started itself included, so it cannot be taken over now; background: background work runs that taking over ends; account: its work would run as the owner's Linux account too; scheduled: its armed scheduled inputs, as in scheduled_input_list. sendId: that of the message it answers. It is absent when a take_over_session is asked again, and from an older console; the page then takes it as being about the question it has open, and without one says that the message was not sent and gives no text back" },
  "session_has_owner":        { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "A session that had no owner has one: {localId, mine, forkRefusal, readable, tightened}, tightened (to the new owner alone, when something was) saying which Codex value is tighter now; forkRefusal being why the receiver may not fork it, or empty, and readable false for a page that may no longer read it, which then holds back what is written there. Sent to the pages that could read it when it was taken over, to one that asks too late, and with a Linux account per person to the pages on it when writing into it claimed it" },
  "session_takeover_refused": { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "The session was not taken over: {localId, text}" },
  "queued_message_ack":       { direction: "c2s", handler: "lib/project-user-message.js", description: "A page restored dropped chat text to its composer: {messageIds: [uuid, ...]}, at most 50 ids (the rest are ignored). The server removes the named records it kept from queued_message_cancelled (dropped) that are the sender's to have and saves the session; a record of another person stays, with no answer; an id that is malformed or not kept changes nothing. No reply" },
  "user_message":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Echo of the user message in the timeline" },
  "shell":                    { direction: "c2s", handler: "lib/project-user-shell.js", description: "Run a command typed with !: {command, requestId?}. Only leading whitespace is dropped from the command. The server checks in order: the setting off, OS-user isolation, plan mode, a running turn or command, no live query, an adapter without runUserShellCommand, then the permission gate as a Bash tool call. Answered with shell_result. A stop request cancels a pending approval and aborts a running command" },
  "shell_result":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "The outcome of a shell request, sent to every client viewing the session and recorded in its history: {requestId, command, exitCode, durationMs, output, truncated, timedOut, interrupted}, plus refused:true with reason (disabled, empty, os_users, plan, no_terminal, busy, no_query, unsupported) and message, denied:true when the gate did not approve it, or error:true (output carries the message) when it could not run" },
  "set_user_shell_settings":  { direction: "c2s", handler: "lib/project-user-shell.js", description: "Change the ! settings (admin only): userShellEnabled, userShellTimeoutMinutes, userShellMaxOutputKiB" },
  "user_shell_settings":      { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "The ! settings, sent on connect and to every client after a change: userShellEnabled (default true), userShellTimeoutMinutes (default 10), userShellMaxOutputKiB (default 256)" },
  "delta":                    { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Incremental text delta from the assistant" },
  "result":                   { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Final assistant result text" },
  "status":                   { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Processing status update (e.g. 'processing')" },
  "done":                     { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Query complete, includes exit code" },
  "error":                    { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Error message from server" },
  "info":                     { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Project info payload sent on connection. A connect's also carries userId (empty without a person) and draftMark (new for each run of a project's sessions)" },
  "stderr":                   { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "stderr output from Claude process" },
  "compacting":               { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Conversation compaction in progress (active: true/false)" },
  "message_uuid":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "UUID assigned to a user or assistant message" },
  "prompt_suggestion":        { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Suggested follow-up prompt from the assistant" },
  "context_preview":          { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Preview of context sources included in a query" },
  // lr-66c118 fold-in: found missing from this schema by the new CI
  // absence-invariant (test/activity-state-lr-66c118.test.js) that scans
  // every real sendAndRecord(session, { type: "..." }) call site — these 4
  // were live, sent types with no documentation entry.
  "plan_content":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Plan-mode content for the plan card" },
  "system_info":              { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Plain system notice in the timeline (e.g. a context compaction marker)" },
  "sdk_notification":         { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Informational notification surfaced from the vendor SDK" },
  "diagnostic":               { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Diagnostic for the Diagnostics panel, a passive log that raises no pop-up (settings preflight, memory shedding, adapter warnings). A message with persistent:true is a state, not a notice: a repeat replaces the earlier entry of the same source. The build-update confirmation (source build-update, action confirm_build_update_restart, with the offer's token) is sent only to the admin who asked and opens the offer's confirm step in the Activity tray" },

  "diagnostic_retract":       { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Withdraws every diagnostic of one source (source) because its condition no longer holds; sent when the installed build is adopted while an update offer is shown" },

  "build_update_decline":     { direction: "c2s", handler: "lib/project-sessions-daemon.js", description: "Admin declines the standing build-update offer (build: the offer's build pair, loadedBuildSha:installedBuildSha, as the admin saw it; a decline naming another pair than the one standing is ignored and logged): it is withdrawn from every admin's feed on every device and stays quiet for the cooldown. No reply: the feed's activity_changed carries the withdrawal" },

  "restart_for_build_update": { direction: "c2s", handler: "lib/project-sessions-daemon.js", description: "Admin request to adopt the installed build. Without confirmToken it asks for the offer (what a restart would end) and restarts nothing; with the token of an offer the daemon issued it schedules the restart. The client sets requestId (a string of at most 64 characters) on every request so it can match the answer to the pending click" },
  "restart_for_build_update_result": { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Answer to restart_for_build_update. ok:true means the restart is scheduled or already was (any request while one waits gets ok:true and the pending-restart diagnostic, never another offer); otherwise the request was refused (unknown or expired token) and a fresh offer may follow as a diagnostic; a changed session set is never a refusal, and the client gives its action buttons back. requestId is echoed unchanged from the request (absent if the request carried none or an over-long one); a client settles only the pending slot with the matching requestId and ignores any other answer" },

  // -----------------------------------------------------------------------
  // Thinking
  // -----------------------------------------------------------------------
  "thinking_start":           { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Assistant started a thinking block" },
  "thinking_delta":           { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Incremental thinking text delta" },
  "thinking_stop":            { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Thinking block finished, includes duration" },

  // -----------------------------------------------------------------------
  // Tools
  // -----------------------------------------------------------------------
  "tool_start":               { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Assistant started a tool use block" },
  "tool_executing":           { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Tool is executing with parsed input" },
  "tool_result":              { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Tool execution result" },
  "slash_command_result":     { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Output of a slash command" },

  // -----------------------------------------------------------------------
  // Subagents / tasks
  // -----------------------------------------------------------------------
  "subagent_activity":        { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Activity indicator for a subagent" },
  "subagent_tool":            { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Subagent tool use event" },
  "subagent_done":            { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Subagent task completed" },
  "team_state":               { direction: "s2c", handler: "lib/public/modules/team-panel.js", description: "Full team snapshot: members, tasks, state" },
  "team_member_update":       { direction: "s2c", handler: "lib/public/modules/team-panel.js", description: "Single teammate liveness/activity change" },
  "team_task_update":         { direction: "s2c", handler: "lib/public/modules/team-panel.js", description: "Shared task state change" },
  "team_message":             { direction: "s2c", handler: "lib/public/modules/team-panel.js", description: "Teammate SendMessage event (peer DM)" },
  "team_gone":                { direction: "s2c", handler: "lib/public/modules/team-panel.js", description: "Team was deleted/cleaned up" },
  "team_request_state":       { direction: "c2s", handler: "lib/project-team.js", description: "Client requests current team snapshot" },
  "team_traffic_request":     { direction: "c2s", handler: "lib/team-traffic-ws.js", description: "Ask for the agent-to-agent traffic through the console that this connection may read" },
  "team_traffic":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Agent messages (drawn by agent-messages.js): pairs (count, last seen), messages, pending scheduled inputs, withheld count and reasons" },
  "team_traffic_changed":     { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "An open or send landed; ask again (carries no content)" },
  "agent_roster_request":     { direction: "c2s", handler: "lib/agent-roster-ws.js", description: "Ask for the agent roster" },
  "agent_roster":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "The agent roster (drawn by agent-roster.js): every agent identity the console has seen, each {key, lastSeen, places [{source, project, session, lastSeen}], avatar, group, vendor}; avatar is {style, seed}, {custom} (a custom-icon slug) or null; group is agent, helper or model and vendor the vendor whose list held a helper or model. Sent to a connection on connect and on request, limited to the projects that connection may read (an agent with no readable place is omitted; lastSeen is the latest among the readable places; no firstSeen is sent); the avatar map every agent label resolves from" },
  "agent_roster_changed":     { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "The agent roster changed; send agent_roster_request (carries no content)" },
  "agent_avatar_set":         { direction: "c2s", handler: "lib/agent-roster-ws.js", description: "Choose the avatar of a seen agent: {key, avatar}; avatar is {style, seed}, {custom} or null to clear" },
  "agent_avatar_set_result":  { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "The outcome of agent_avatar_set for the client that asked: {key, ok, error?}" },
  "task_started":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Background task started; subagentType is the agent kind the SDK reports, absent when it reports none" },
  "task_progress":            { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Background task progress update; subagentType as on task_started" },
  // lr-66c118 fold-in: see the plan_content/sdk_notification/diagnostic note above.
  "task_updated":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Background task status/description patch" },

  // -----------------------------------------------------------------------
  // Operator prompts: one shape for every kind (lib/prompt-registry.js).
  // kind is permission, plan, ask_user or elicitation; the kind's own fields
  // ride flat on the message (permission/plan: toolName, toolInput,
  // decisionReason, vendor, and for permission the SDK's hints when set:
  // suppressAlwaysAllowRule, defaultToNo, matchedAskRule, and noSessionGrant when no
  // session grant can answer the ask, else grantCover (what Allow for session covers);
  // ask_user: input; elicitation: serverName,
  // message, mode, url, elicitationId, requestedSchema).
  // -----------------------------------------------------------------------
  "prompt_request":           { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "A prompt awaits the operator: {requestId, kind, toolUseId, label: {project, session, agent, agentKind?}, ...kind fields} (label names whose prompt it is; a background agent's carries agentKind, its kind, and in agent its task text, else agent is empty). On history replay it carries promptState {state: pending|resolved|cancelled, decision|answers|skipped|action, reason}, the server's authoritative state for the prompt at replay time" },
  "prompt_pending":           { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "A prompt still awaiting the operator, re-presented on connect and session switch; same fields as prompt_request" },
  "prompt_response":          { direction: "c2s", handler: "lib/project-prompt-responses.js", description: "The operator's answer: {requestId, kind, ...} with decision (+ feedback, planContent) for permission/plan, answers or decision:\"skip\" for ask_user (answers keyed by question index; each a label or text, or for a multi-select question the list of chosen labels), action (+ content, held to the requested schema) for elicitation. The kind is required and must match the prompt's. Decision allow_always grants the whole tool (Skill: the one skill) for the rest of the session, but only for an ask a session grant can answer, which is one carrying none of suppressAlwaysAllowRule, defaultToNo and matchedAskRule (the prompt_request carries noSessionGrant otherwise). To a permission prompt that carries suppressAlwaysAllowRule it settles nothing: the prompt is sent again as prompt_pending. To one carrying defaultToNo or matchedAskRule it is allowed once, no grant is stored and prompt_resolved carries sessionGrantStored:false. The Claude Code CLI offers no persistent choice its own rules will not honour, and the console holds to the same. A prompt of the extension kind is never answered this way" },
  "prompt_resolved":          { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "A prompt was answered: {requestId, kind, decision|answers|skipped|action, source?}; a permission prompt forced by a user ask rule also carries matchedAskRule, and an allow_always answer that was allowed once with no grant stored carries sessionGrantStored:false. source says who answered, as {kind:\"ws\", clientId, user} for a browser connection (clientId is a per-connection label, user the user id or null) or {kind:\"push\", action, user} for a push notification answer, or the string user or caller:<name> for an answer from the answer-prompt CLI verb; it is absent when the answering path named none. The same source is written to the journal line the settle logs. Prompt content is never part of a source" },
  "prompt_cancel":            { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "A prompt ended without an answer: {requestId, kind, reason, source}; reason is aborted, expired, turn_ended, query_ended, rewind, cleared or shutdown; source says who or what ended it: user, timeout, session_end, daemon_restart, worker, caller:<name> or unspecified (a replayed ending recorded before cancels carried a source). promptState on a replayed request carries the same source for a cancelled prompt. Reason \"stale\" is sent only to a client whose prompt_response named a prompt the server no longer holds, and is not recorded in history" },

  // Aliases kept for compatibility: the s2c types appear in history recorded
  // before prompts had one shape (the client maps them onto the prompt_*
  // handlers), and the c2s types are still accepted from a page loaded
  // before an upgrade. Nothing records or sends the s2c aliases any more,
  // except permission_cancel {reason: "stale"} in reply to a
  // permission_response.
  "list_session_grants":      { direction: "c2s", handler: "lib/project-session-grants.js", description: "Ask for a session's Allow for Session grants: {sessionId?} (the connection's own session when absent). Answered with session_grants to the asker; refused silently for a session the user may not see" },
  "revoke_session_grant":     { direction: "c2s", handler: "lib/project-session-grants.js", description: "Revoke one Allow for Session grant: {sessionId?, key}. Persisted at once and in force on the session's next tool call; every client viewing the session gets the resulting session_grants. Authorized by mayAnswerPrompt (lib/prompt-access.js), the rule that lets a user answer the session's prompts. For a session that rule refuses, the asker alone gets session_grants with an error string and no grants" },
  "session_grants":           { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "A session's grants as {sessionId, grants: [{key, tool, wholeTool, text}]}; wholeTool marks a grant that covers every call of the tool (every grant except a Skill one). A refused revoke is {sessionId, error} with no grants" },
  "permission_request":       { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Alias of prompt_request (kind permission or plan); history carries permissionState or promptState" },
  "permission_request_pending": { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Alias of prompt_pending (kind permission or plan)" },
  "permission_response":      { direction: "c2s", handler: "lib/project-prompt-responses.js", description: "Alias of prompt_response for kinds permission and plan: {requestId, decision, feedback, planContent}" },
  "permission_resolved":      { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Alias of prompt_resolved (kind permission or plan)" },
  "permission_cancel":        { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Alias of prompt_cancel (kind permission or plan); the stale reply to a permission_response" },
  "ask_user_response":        { direction: "c2s", handler: "lib/project-prompt-responses.js", description: "Alias of prompt_response for kind ask_user: {toolId, answers}; toolId is the prompt's requestId" },
  "ask_user_answered":        { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Alias of prompt_resolved (kind ask_user) keyed by toolId; without answers, the question ended unanswered" },
  "elicitation_request":      { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Alias of prompt_request (kind elicitation)" },
  "elicitation_response":     { direction: "c2s", handler: "lib/project-prompt-responses.js", description: "Alias of prompt_response for kind elicitation: {requestId, action, content}" },
  "elicitation_resolved":     { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Alias of prompt_resolved (kind elicitation)" },

  // -----------------------------------------------------------------------
  // Stop / control
  // -----------------------------------------------------------------------
  "stop":                     { direction: "c2s", handler: "lib/project-sessions.js", description: "Stop the current assistant query" },
  "stop_task":                { direction: "c2s", handler: "lib/project-session-tasks.js", description: "Stop one background task by ID: {taskId}. The task ends and the session keeps running (an agent without per-task stop ends the turn instead)" },
  "stop_all_tasks":           { direction: "c2s", handler: "lib/project-session-tasks.js", description: "Stop all of the session's background tasks by ending the session, as stop does: the Stop all action of the tasks panel" },
  "background_tasks":         { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "The session's live background tasks as {localId, tasks: [{id, type, label, started, status}]}: the whole current list, sent on every change and to a client that starts viewing the session. Only for an agent with the backgroundTasks capability" },
  "list_subagents":           { direction: "c2s", handler: "lib/project-session-tasks.js", description: "Ask for the subagents a session has spawned: {sessionId?} (the connection's own session when absent). Answered with subagent_list to the asker" },
  "subagent_list":            { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "A session's subagents as {sessionId, subagents: [{id, running, label}]}; {sessionId, error} when the session is not available to the asker or cannot be read" },
  "get_subagent_messages":    { direction: "c2s", handler: "lib/project-session-tasks.js", description: "Read one subagent's transcript: {sessionId?, agentId, limit?, offset?}. Read-only; the id must be one the session lists. Answered with subagent_transcript to the asker" },
  "subagent_transcript":      { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "One subagent's messages as {sessionId, agentId, messages: [{uuid, role, parentAgentId, blocks}], offset, hasMore}; {sessionId, agentId, error} when it cannot be read" },
  "session_mcp_request":      { direction: "c2s", handler: "lib/project-session-runtime.js", description: "A live session's MCP servers: {action: status|reconnect|toggle|add|remove, sessionId?, name?, enabled?, config?, requestId?}. status reads; the rest are for the session's owner or an administrator. Only for an agent with the mcpRuntime capability. Answered with session_mcp_state" },
  "session_mcp_state":        { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "A session's MCP servers as {sessionId, servers: [{name, status, error, scope, source, serverInfo, transport, endpoint, tools, sessionScoped}], result?: {added, removed, errors}, notice?, requestId?}; {sessionId, error} when refused or failed, {sessionId, unsupported: true} for an agent without mcpRuntime. A change is sent to every client of the session, a read to its asker" },
  "session_extensibility_request": { direction: "c2s", handler: "lib/project-session-runtime.js", description: "A live session's plugins, output styles and hooks: {action: state|reload_plugins|reload_output_styles|select_output_style, sessionId?, name?, requestId?}. state reads; the rest are for the session's owner or an administrator. Only for an agent with the extensibility capability. Answered with session_extensibility_state" },
  "session_extensibility_state": { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "A session's plugins, output styles and hooks as {sessionId, live, plugins, pluginErrors, outputStyle, styles, hooks: {scopes: [{scope, hooks, disabled, error}]}, notice?, requestId?}; {sessionId, error} when refused or failed, {sessionId, unsupported: true} for an agent without extensibility" },
  "kill_process":             { direction: "c2s", handler: "lib/project-sessions-daemon.js", description: "Kill a system process by PID" },
  "process_killed":           { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Process was successfully killed" },
  "process_conflict":         { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Conflict: another process is using the session" },

  // -----------------------------------------------------------------------
  // Context / usage
  // -----------------------------------------------------------------------
  "context_usage":            { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Token usage and context window stats" },
  "context_live":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Throttled mid-turn context fill (used tokens, vendor window when known); live only, never replayed" },
  "context_overflow":        { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Conversation too long to continue" },

  // -----------------------------------------------------------------------
  // Auth
  // -----------------------------------------------------------------------
  "auth_required":            { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Authentication required (e.g. API key needed)" },

  // -----------------------------------------------------------------------
  // Rate limiting / scheduling
  // -----------------------------------------------------------------------
  "rate_limit":               { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Rate limit hit, includes wait time" },
  "rate_limit_usage":         { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Current rate limit usage stats" },
  // Scheduled input (lib/scheduled-input/): a once message or a recurring
  // input with an end. The scheduled_message_* names are the original ones, kept;
  // a current client takes its state from scheduled_input_list alone.
  "schedule_message":         { direction: "c2s", handler: "lib/scheduled-input/ws.js", description: "Schedule input for the session on screen: once ({ text, resetsAt }) or recurring ({ text, kind, every, until | count })" },
  "send_scheduled_now":       { direction: "c2s", handler: "lib/scheduled-input/ws.js", description: "Send a scheduled input immediately ({ id?, requestId? }), into a running turn if need be" },
  "cancel_scheduled_message": { direction: "c2s", handler: "lib/scheduled-input/ws.js", description: "Cancel a scheduled input ({ id?, requestId? })" },
  "scheduled_input_list_request": { direction: "c2s", handler: "lib/scheduled-input/ws.js", description: "Ask for the armed scheduled inputs of the session on screen" },
  "scheduled_input_list":     { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "The armed scheduled inputs of a session, in full, after every change" },
  "scheduled_request_result": { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "The answer to a send_scheduled_now or cancel_scheduled_message that carried a requestId (carries requestId, id, ok)" },
  "scheduled_message_queued": { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "A scheduled input was queued (older clients draw their bubble from it; also carries id, kind, every, until, count)" },
  "scheduled_message_sent":   { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "A scheduled input was sent (carries id, kind and final)" },
  "scheduled_message_cancelled": { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "A scheduled input was cancelled or ended (carries id and reason)" },
  "auto_continue_scheduled":  { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Auto-continue was scheduled after rate limit" },
  "auto_continue_fired":      { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Auto-continue timer fired" },

  // -----------------------------------------------------------------------
  // Model / config
  // -----------------------------------------------------------------------
  "set_model":                { direction: "c2s", handler: "lib/project-sessions-config.js", description: "Set the model for the current session" },
  "set_server_default_model": { direction: "c2s", handler: "lib/project-sessions-config.js", description: "Set the server-wide default model" },
  "set_project_default_model": { direction: "c2s", handler: "lib/project-sessions-config.js", description: "Set the project default model" },
  "set_permission_mode":      { direction: "c2s", handler: "lib/project-sessions-config.js", description: "Set permission mode for the current session" },
  "set_server_default_mode":  { direction: "c2s", handler: "lib/project-sessions-config.js", description: "Set the server-wide default permission mode; applyToRunning: true also re-modes this project's sessions" },
  "set_permission_settings":  { direction: "c2s", handler: "lib/project-permission-settings.js", description: "Change the server-wide permission settings (admin only): autoApproveReadOnly, openedSessionMode, triggerTurnOrigin" },
  "set_project_default_mode": { direction: "c2s", handler: "lib/project-sessions-config.js", description: "Set the project default permission mode" },
  "set_effort":               { direction: "c2s", handler: "lib/project-sessions-config.js", description: "Set effort level for the current session only; saved with the session" },
  "set_server_default_effort": { direction: "c2s", handler: "lib/project-sessions-config.js", description: "Set and persist the server-wide default effort level; changes no running session" },
  "set_project_default_effort": { direction: "c2s", handler: "lib/project-sessions-config.js", description: "Set and persist the project default effort level; changes no running session" },
  "set_betas":                { direction: "c2s", handler: "lib/project-sessions-tuning.js", description: "Set beta feature flags for the current session only; saved with the session" },
  "set_server_default_betas": { direction: "c2s", handler: "lib/project-sessions-tuning.js", description: "Set and persist the server-wide default beta flags; changes no running session" },
  "set_project_default_betas": { direction: "c2s", handler: "lib/project-sessions-tuning.js", description: "Set and persist the project default beta flags; changes no running session" },
  "set_thinking":             { direction: "c2s", handler: "lib/project-sessions-tuning.js", description: "Set thinking mode and budget (budgetTokens) for the current session only; saved with the session" },
  "set_server_default_thinking": { direction: "c2s", handler: "lib/project-sessions-tuning.js", description: "Set and persist the server-wide default thinking mode and budget (budgetTokens); admin only, changes no running session" },
  "set_project_default_thinking": { direction: "c2s", handler: "lib/project-sessions-tuning.js", description: "Set and persist the project default thinking mode and budget (budgetTokens); changes no running session" },
  "set_codex_approval":       { direction: "c2s", handler: "lib/project-sessions-tuning.js", description: "Set the Codex approval policy (approval) for the current session only; saved with the session, answered with codex_config to that session's clients" },
  "set_codex_sandbox":        { direction: "c2s", handler: "lib/project-sessions-tuning.js", description: "Set the Codex sandbox (sandbox) for the current session only; saved with the session, answered with codex_config to that session's clients" },
  "set_codex_websearch":      { direction: "c2s", handler: "lib/project-sessions-tuning.js", description: "Set the Codex web search mode (webSearch; empty clears it) for the current session only; saved with the session, answered with codex_config to that session's clients" },
  "set_server_default_codex_approval": { direction: "c2s", handler: "lib/project-sessions-tuning.js", description: "Set and persist the server-wide default Codex approval policy (approval; empty clears it); admin only, changes no running session" },
  "set_server_default_codex_sandbox": { direction: "c2s", handler: "lib/project-sessions-tuning.js", description: "Set and persist the server-wide default Codex sandbox (sandbox; empty clears it); admin only, changes no running session" },
  "set_server_default_codex_websearch": { direction: "c2s", handler: "lib/project-sessions-tuning.js", description: "Set and persist the server-wide default Codex web search mode (webSearch; empty clears it); admin only, changes no running session" },
  "set_project_default_codex_approval": { direction: "c2s", handler: "lib/project-sessions-tuning.js", description: "Set and persist the project default Codex approval policy (approval; empty clears it); changes no running session" },
  "set_project_default_codex_sandbox": { direction: "c2s", handler: "lib/project-sessions-tuning.js", description: "Set and persist the project default Codex sandbox (sandbox; empty clears it); changes no running session" },
  "set_project_default_codex_websearch": { direction: "c2s", handler: "lib/project-sessions-tuning.js", description: "Set and persist the project default Codex web search mode (webSearch; empty clears it); changes no running session" },
  "set_server_default_agent_feature": { direction: "c2s", handler: "lib/project-sessions-features.js", description: "Switch an agent's optional feature for the server: {agent, feature, value}, value true, false or null (no choice); admin only, holds from the next start of an agent" },
  "set_project_default_agent_feature": { direction: "c2s", handler: "lib/project-sessions-features.js", description: "Switch an agent's optional feature for the project: {agent, feature, value}, value true, false or null (as the server); admin or project owner, holds from the next start of an agent" },
  "codex_config":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "The Codex approval policy, sandbox and web search of the session a client views (its own, else the saved default, else the built-in one, which for web search is empty: none chosen); sent on connect, on a session switch, at the start of a plan with a cleared context, on a fork and after a set_codex_* change, to that session's clients only" },
  "model_info":               { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Current model and available models list" },
  "vendor_registry":          { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Every registered agent with display data, install state, login command, capabilities and optionalFeatures ({id, label, description, defaultOn}); the agent picker and capability-gated controls render from it" },
  "recheck_vendors":          { direction: "c2s", handler: "lib/project-sessions-config.js", description: "Look again for installed agents and broadcast the vendor registry" },
  "config_state":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Config state for the session a client views: its model, mode, modeChosen (sent with mode; whether somebody chose it), unavailableModes (modes the vendor refused for it, with the refusal text), effort, betas, thinking and thinkingBudget. A push that describes a default carries only the field that changed; a field a push omits leaves the client's value as it is" },
  "saved_defaults":           { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "The saved server and project defaults the Settings pickers show, as stored and not merged: {server, project}, each {model, mode, effort, betas, thinking, thinkingBudget, codexApproval, codexSandbox, codexWebSearch} with null (betas []) for a value that level has not set, and agentFeatures (agent -> feature -> true or false) on a level that has a choice. Sent on connect and after any default changes (a server default change sends it in every project); never a session's values" },
  "permission_settings":      { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "The server-wide permission settings: autoApproveReadOnly, openedSessionMode, triggerTurnOrigin" },
  "set_prompt_expiry_settings": { direction: "c2s", handler: "lib/project-prompt-expiry-settings.js", description: "Change how long an unanswered prompt waits before it expires (admin only): {promptExpiryMinutes}, a whole number of minutes, 0 for no expiry. Anything else is refused with an error and nothing is saved; the default (30) removes the key from daemon.json. Applies to the next prompt" },
  "set_session_prompt_expiry": { direction: "c2s", handler: "lib/project-prompt-expiry-settings.js", description: "Change the unanswered-prompt expiry of the current session only (admin only): {promptExpiryMinutes}, a whole number of minutes, 0 for no expiry, null to use the server value again. Saved with the session; applies to the next prompt it raises. Answered with prompt_expiry_settings carrying sessionPromptExpiryMinutes" },
  "prompt_expiry_settings":   { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "The prompt expiry setting, sent on connect and to every client after a change: {promptExpiryMinutes} (default 30, 0 means no expiry). The answer to set_session_prompt_expiry also carries sessionPromptExpiryMinutes (null when the session uses the server value)" },
  "permission_mode_applied":  { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Result of applying a new default mode to the running sessions: applied count and skipped sessions with reasons" },
  "slash_commands":           { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Available slash commands list" },
  "fast_mode_state":          { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Fast mode toggle state" },
  "client_count":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Number of connected clients" },

  // -----------------------------------------------------------------------
  // Rewind
  // -----------------------------------------------------------------------
  "my_permissions":           { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "The permissions in force for the connection's user, on connect and after a change of rights: {permissions, importRefusal}, importRefusal being why they may not import a conversation made in a terminal, or empty" },
  "rewind_preview":           { direction: "c2s", handler: "lib/project-sessions.js", description: "Request a preview of rewinding to a message UUID" },
  "rewind_execute":           { direction: "c2s", handler: "lib/project-sessions.js", description: "Execute the rewind to a message UUID" },
  "rewind_preview_result":    { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Rewind preview data and diffs" },
  "rewind_complete":          { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Rewind executed successfully" },
  "rewind_error":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Rewind failed" },

  // -----------------------------------------------------------------------
  // Cursors / presence
  // -----------------------------------------------------------------------
  "cursor_move":              { direction: "both", handler: "lib/project-sessions-presence.js", description: "Cursor position update from a user" },
  "cursor_leave":             { direction: "both", handler: "lib/project-sessions-presence.js", description: "User cursor left the viewport" },
  "text_select":              { direction: "both", handler: "lib/project-sessions-presence.js", description: "Text selection ranges from a user" },

  // -----------------------------------------------------------------------
  // Push notifications and their preferences. What a page shows for a
  // notification is the activity feed's item (below), not a message of its own.
  // -----------------------------------------------------------------------
  "set_session_prompt_reminders": { direction: "c2s", handler: "lib/project-sessions-flags.js", description: "Turn reminders for a session's unanswered prompts on or off: {sessionId, enabled}" },
  "person_setting":           { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "A setting of the person changed ({name, value}); sent to every connection of that person, and of nobody else" },
  "notification_prefs":       { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "The user's per-type notification preferences ({prefs: {banner|sound|push: {category: boolean}}, preset, known, categories, presets}); sent on connect and to every connection of the user after a change" },
  "notification_prefs_set":   { direction: "c2s", handler: "lib/notification-prefs-ws.js", description: "Change the user's notification preferences by preset name or per-cell patch: {preset?, surfaces?}" },
  "notification_prefs_migrate": { direction: "c2s", handler: "lib/notification-prefs-ws.js", description: "Seed the user's server-side preferences from what the browser held, once: {legacy: {sound}}" },
  "push_subscribe":           { direction: "c2s", handler: "lib/project-sessions.js", description: "Register a push notification subscription" },

  // -----------------------------------------------------------------------
  // Activity feed (lib/activity-feed/): one server registry of what the console
  // is doing, waiting on or has done, each item shown only to the viewers who
  // may see it. The page draws the Activity indicator, the tray and the prompt
  // banners from it and from nothing else.
  // -----------------------------------------------------------------------
  "activity_snapshot":        { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "The viewer's whole activity feed, sent on connect after the notification preferences: {at, items}, each {id, source, kind, slug, sessionId, requestId, audience, state, needsAttention, actionable, title, detail, dueAt, createdAt, updatedAt, expiresAt, notifyType, category, meta, acked}; at is the server time of the snapshot; replaces what the page held" },
  "activity_changed":         { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Changes to the viewer's feed, coalesced per tick: {upserts: [item], removed: [id]}. An id in removed is one the viewer already held and no longer may see or that ended; no other id is ever sent" },
  "activity_ack":             { direction: "c2s", handler: "lib/activity-feed/ws.js", description: "Acknowledge items for this user on every device: {ids}, at most 50. An id the user may not see changes nothing and gets no answer. The ack is the user's own and survives a restart; an item that changes afterwards is unacknowledged again" },

  // -----------------------------------------------------------------------
  // Updates
  // -----------------------------------------------------------------------
  "set_update_channel":       { direction: "c2s", handler: "lib/project-sessions-daemon.js", description: "Set the update channel (stable/beta)" },
  "check_update":             { direction: "c2s", handler: "lib/project-sessions-daemon.js", description: "Check if an update is available" },
  "update_now":               { direction: "c2s", handler: "lib/project-sessions-daemon.js", description: "Start the update process" },
  "update_available":         { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "A new version is available" },
  "up_to_date":               { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Server is already on the latest version" },
  "update_started":           { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Update download/install has started" },
  "update_failed":            { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "The update did not take place, and why" },

  // -----------------------------------------------------------------------
  // Process stats
  // -----------------------------------------------------------------------
  "process_stats":            { direction: "both", handler: "lib/project-sessions-daemon.js", description: "Request (c2s) or response (s2c) of system process stats" },

  // -----------------------------------------------------------------------
  // Server settings / daemon
  // -----------------------------------------------------------------------
  "get_daemon_config":        { direction: "c2s", handler: "lib/project-sessions-daemon.js", description: "Request daemon configuration" },
  "daemon_config":            { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Daemon configuration payload" },
  "set_keep_awake":           { direction: "c2s", handler: "lib/project-sessions-daemon.js", description: "Enable or disable keep-awake" },
  "set_keep_awake_result":    { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Keep-awake setting result" },
  "keep_awake_changed":       { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Broadcast: keep-awake state changed" },
  "set_image_retention":      { direction: "c2s", handler: "lib/project-sessions-daemon.js", description: "Set image retention period in days" },
  "set_image_retention_result": { direction: "s2c", handler: "lib/public/modules/server-settings.js", description: "Image retention setting result" },
  "set_mem_available_threshold": { direction: "c2s", handler: "lib/project-sessions-daemon.js", description: "Set the minimum available memory threshold (MB) for new queries" },
  "set_mem_available_threshold_result": { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "MemAvailable threshold setting result" },
  "mem_available_threshold_changed": { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Broadcast: MemAvailable threshold changed" },
  "set_tokens_per_mb_headroom": { direction: "c2s", handler: "lib/project-sessions-daemon.js", description: "Set the context token density per MB of cgroup headroom" },
  "set_tokens_per_mb_headroom_result": { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Tokens per MB headroom setting result" },
  "tokens_per_mb_headroom_changed": { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Broadcast: tokens per MB headroom setting changed" },
  "set_prompt_reminders": { direction: "c2s", handler: "lib/project-sessions-daemon.js", description: "Set the prompt reminder schedule { enabled, scheduleMinutes, repeatMinutes } (admin only)" },
  "set_prompt_reminders_result": { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Prompt reminder schedule setting result" },
  "prompt_reminders_changed": { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Broadcast: prompt reminder schedule changed" },
  "set_outbound_retention_days": { direction: "c2s", handler: "lib/project-sessions-daemon.js", description: "Set how many days the outbound ledger keeps entries (admin only)" },
  "set_outbound_retention_days_result": { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Outbound retention setting result" },
  "outbound_retention_changed": { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Broadcast: outbound ledger retention changed" },
  "shutdown_server":          { direction: "c2s", handler: "lib/project-sessions-daemon.js", description: "Request server shutdown" },
  "shutdown_server_result":   { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Shutdown request result" },
  "restart_server":           { direction: "c2s", handler: "lib/project-sessions-daemon.js", description: "Request server restart" },
  "restart_server_result":    { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Restart request result" },
  "toast":                    { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Ephemeral toast notification" },

  // -----------------------------------------------------------------------
  // Projects
  // -----------------------------------------------------------------------
  "browse_dir":               { direction: "c2s", handler: "lib/project-sessions-projects.js", description: "Browse directory entries for project creation" },
  "browse_dir_result":        { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Directory listing result" },
  "add_project":              { direction: "c2s", handler: "lib/project-sessions-projects.js", description: "Add an existing directory as a project" },
  "add_project_result":       { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Add project result" },
  "create_project":           { direction: "c2s", handler: "lib/project-sessions-projects.js", description: "Create a new empty project directory" },
  "clone_project":            { direction: "c2s", handler: "lib/project-sessions-projects.js", description: "Clone a git repository as a new project" },
  "clone_project_progress":   { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Git clone progress indicator" },
  "create_worktree":          { direction: "c2s", handler: "lib/project-sessions-projects.js", description: "Create a git worktree branch as a new project" },
  "create_worktree_result":   { direction: "s2c", handler: "lib/public/modules/sidebar-worktree-modal.js", description: "Worktree creation result" },
  "remove_project_check":     { direction: "c2s", handler: "lib/project-sessions-projects.js", description: "Check how many schedules a project has before removal" },
  "remove_project_check_result": { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Schedule count for project about to be removed" },
  "remove_project":           { direction: "c2s", handler: "lib/project-sessions-projects.js", description: "Remove a project" },
  "remove_project_result":    { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Remove project result" },
  "reorder_projects":         { direction: "c2s", handler: "lib/project-sessions-projects.js", description: "Reorder project list by slug array" },
  "reorder_projects_result":  { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Reorder result" },
  "set_project_title":        { direction: "c2s", handler: "lib/project-sessions-projects.js", description: "Rename a project" },
  "set_project_title_result": { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Rename project result" },
  "set_project_icon":         { direction: "c2s", handler: "lib/project-sessions-projects.js", description: "Set or clear a project emoji icon" },
  "set_project_icon_result":  { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Set icon result" },
  "set_project_preferred_agent":        { direction: "c2s", handler: "lib/project-sessions-projects.js", description: "Set or clear the preferred agent for a project" },
  "set_project_preferred_agent_result": { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Set preferred agent result" },
  "set_project_folder":       { direction: "c2s", handler: "lib/project-sessions-projects.js", description: "Move a project into a named folder, or clear its folder (null)" },
  "set_project_folder_result":{ direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Set project folder result" },
  "rename_project_folder":    { direction: "c2s", handler: "lib/project-sessions-projects.js", description: "Rename a folder across all projects that share it" },
  "rename_project_folder_result": { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Rename folder result" },
  "set_folder_icon":          { direction: "c2s", handler: "lib/project-sessions-projects.js", description: "Set or clear the emoji icon for a named folder" },
  "set_folder_icon_result":   { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Set folder icon result" },
  "rename_custom_icon":       { direction: "c2s", handler: "lib/project-sessions-projects.js", description: "Rename a custom-icon upload (oldSlug -> newSlug), rewriting all project/folder references atomically" },
  "rename_custom_icon_result": { direction: "s2c", handler: "lib/public/modules/custom-icons-settings.js", description: "Custom icon rename result" },
  "transfer_project_owner":   { direction: "c2s", handler: "lib/project-sessions-projects.js", description: "Transfer project ownership to another user" },
  "project_owner_changed":    { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Project ownership was transferred" },
  "project_file_access":      { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Access to a project's files that did not follow a change, to the person who made it" },
  "projects_updated":         { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Broadcast: project list changed" },
  "schedule_move":            { direction: "c2s", handler: "lib/project-sessions-projects.js", description: "Move a schedule to a different project" },
  "schedule_move_result":     { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Schedule move result" },

  // -----------------------------------------------------------------------
  // Filesystem
  // -----------------------------------------------------------------------
  "fs_list":                  { direction: "c2s", handler: "lib/project-filesystem.js", description: "List directory contents" },
  "fs_list_result":           { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Directory listing result" },
  "fs_search":                { direction: "c2s", handler: "lib/project-filesystem.js", description: "Search files by name" },
  "fs_search_result":         { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "File search results" },
  "fs_read":                  { direction: "c2s", handler: "lib/project-filesystem.js", description: "Read file contents" },
  "fs_read_result":           { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "File content result" },
  "fs_write":                 { direction: "c2s", handler: "lib/project-filesystem.js", description: "Write file contents" },
  "fs_write_result":          { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "File write result" },
  "fs_delete":                { direction: "c2s", handler: "lib/project-filesystem.js", description: "Delete a file" },
  "fs_rename":                { direction: "c2s", handler: "lib/project-filesystem.js", description: "Rename a file" },
  "fs_mkdir":                 { direction: "c2s", handler: "lib/project-filesystem.js", description: "Create a directory" },
  "fs_upload":                { direction: "c2s", handler: "lib/project-filesystem.js", description: "Upload a file" },
  "fs_watch":                 { direction: "c2s", handler: "lib/project-filesystem.js", description: "Start watching a file for changes" },
  "fs_unwatch":               { direction: "c2s", handler: "lib/project-filesystem.js", description: "Stop watching a file" },
  "fs_file_changed":          { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Watched file content changed" },
  "fs_dir_changed":           { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Watched directory contents changed" },
  "fs_file_history":          { direction: "c2s", handler: "lib/project-filesystem.js", description: "Request git history for a file" },
  "fs_file_history_result":   { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Git file history entries" },
  "fs_git_diff":              { direction: "c2s", handler: "lib/project-filesystem.js", description: "Request a git diff for a commit/file" },
  "fs_git_diff_result":       { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Git diff result" },
  "fs_file_at":               { direction: "c2s", handler: "lib/project-filesystem.js", description: "Read a file at a specific git commit hash" },
  "fs_file_at_result":        { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "File content at a specific commit" },

  // -----------------------------------------------------------------------
  // Instructions panel (the files the project's agent loads)
  // -----------------------------------------------------------------------
  "instructions_list":        { direction: "c2s", handler: "lib/project-instructions.js", description: "List the instruction files for an agent in this project" },
  "instructions_list_result": { direction: "s2c", handler: "lib/public/modules/instructions-panel.js", description: "Instruction files with scope and access (no contents)" },
  "instructions_read":        { direction: "c2s", handler: "lib/project-instructions.js", description: "Read one listed instruction file" },
  "instructions_read_result": { direction: "s2c", handler: "lib/public/modules/instructions-panel.js", description: "One instruction file's content and hash, or a refusal" },
  "instructions_write":       { direction: "c2s", handler: "lib/project-instructions.js", description: "Save one listed instruction file against the hash it was read at" },
  "instructions_write_result": { direction: "s2c", handler: "lib/public/modules/instructions-panel.js", description: "Instruction file save result (saved, changed on disk, or refused)" },

  // -----------------------------------------------------------------------
  // Project env / CLAUDE.md
  // -----------------------------------------------------------------------
  "get_project_env":          { direction: "c2s", handler: "lib/project-filesystem.js", description: "Read the project .envrc" },
  "project_env_result":       { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Project .envrc content" },
  "set_project_env":          { direction: "c2s", handler: "lib/project-filesystem.js", description: "Write the project .envrc" },
  "set_project_env_result":   { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Project .envrc write result" },
  "get_idle_compaction":      { direction: "c2s", handler: "lib/project-filesystem.js", description: "Read the Claude idleCompaction user setting" },
  "idle_compaction_result":   { direction: "s2c", handler: "lib/public/modules/server-settings.js", description: "Current idleCompaction value (off, default or on) or a read error" },
  "set_idle_compaction":      { direction: "c2s", handler: "lib/project-filesystem.js", description: "Set idleCompaction off or remove it (default)" },
  "set_idle_compaction_result": { direction: "s2c", handler: "lib/public/modules/server-settings.js", description: "idleCompaction write result" },
  "read_global_claude_md":    { direction: "c2s", handler: "lib/project-filesystem.js", description: "Read the global CLAUDE.md" },
  "global_claude_md_result":  { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Global CLAUDE.md content" },
  "write_global_claude_md":   { direction: "c2s", handler: "lib/project-filesystem.js", description: "Write the global CLAUDE.md" },
  "write_global_claude_md_result": { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Global CLAUDE.md write result" },
  "get_shared_env":           { direction: "c2s", handler: "lib/project-filesystem.js", description: "Read the shared .envrc" },
  "shared_env_result":        { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Shared .envrc content" },
  "set_shared_env":           { direction: "c2s", handler: "lib/project-filesystem.js", description: "Write the shared .envrc" },
  "set_shared_env_result":    { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Shared .envrc write result" },

  // -----------------------------------------------------------------------
  // Context sources
  // -----------------------------------------------------------------------
  "context_sources_save":     { direction: "c2s", handler: "lib/project-user-message.js", description: "Save active context source configuration" },
  "context_sources_state":    { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Current active context sources list" },

  // -----------------------------------------------------------------------
  // Terminal
  // -----------------------------------------------------------------------
  "term_create":              { direction: "c2s", handler: "lib/project-user-message.js", description: "Create a new terminal session" },
  "term_created":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Terminal was created, includes ID" },
  "term_attach":              { direction: "c2s", handler: "lib/project-user-message.js", description: "Attach to a terminal to receive output" },
  "term_detach":              { direction: "c2s", handler: "lib/project-user-message.js", description: "Detach from a terminal" },
  "term_input":               { direction: "c2s", handler: "lib/project-user-message.js", description: "Send input to a terminal" },
  "term_resize":              { direction: "c2s", handler: "lib/project-user-message.js", description: "Resize a terminal" },
  "term_close":               { direction: "c2s", handler: "lib/project-user-message.js", description: "Close a terminal session" },
  "term_rename":              { direction: "c2s", handler: "lib/project-user-message.js", description: "Rename a terminal tab" },
  "term_output":              { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Terminal output data" },
  "term_resized":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Terminal was resized" },
  "term_exited":              { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Terminal process exited" },
  "term_closed":              { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Terminal session was closed" },
  "term_list":                { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Full list of open terminals" },
  "term_error":               { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Terminal error (e.g. access denied)" },

  // -----------------------------------------------------------------------
  // Sticky notes
  // -----------------------------------------------------------------------
  "note_create":              { direction: "c2s", handler: "lib/project-user-message.js", description: "Create a new sticky note" },
  "note_created":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Sticky note was created" },
  "note_update":              { direction: "c2s", handler: "lib/project-user-message.js", description: "Update a sticky note" },
  "note_updated":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Sticky note was updated" },
  "note_delete":              { direction: "c2s", handler: "lib/project-user-message.js", description: "Delete a sticky note" },
  "note_deleted":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Sticky note was deleted" },
  "note_list_request":        { direction: "c2s", handler: "lib/project-user-message.js", description: "Request the full notes list" },
  "note_bring_front":         { direction: "c2s", handler: "lib/project-user-message.js", description: "Bring a note to front (update z-order)" },
  "notes_list":               { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Full list of sticky notes" },

  // -----------------------------------------------------------------------
  // Browser extension
  // -----------------------------------------------------------------------
  "browser_tab_list":         { direction: "c2s", handler: "lib/project-user-message.js", description: "Provide browser tab list from the extension" },
  "extension_result":         { direction: "c2s", handler: "lib/project-user-message.js", description: "Result from a browser extension command; answers the extension-kind prompt named by requestId (lib/prompt-registry.js)" },
  "extension_command":        { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Command for the browser extension to execute; an unanswered command resolves to null after its timeout" },
  "clay_ext_tab_list":        { direction: "s2c", handler: "lib/public/modules/app-misc.js", description: "Browser tab list from the extension (broadcast)" },
  "clay_ext_result":          { direction: "s2c", handler: "lib/public/modules/app-misc.js", description: "Browser extension command result (broadcast)" },
  "clay_ext_command":         { direction: "c2s", handler: "lib/public/modules/app-misc.js", description: "Send a command to the browser extension" },

  // -----------------------------------------------------------------------
  // MCP Bridge (remote MCP servers via Chrome Extension)
  // -----------------------------------------------------------------------
  "mcp_servers_available":    { direction: "c2s", handler: "lib/project-mcp.js", description: "Report available MCP servers from Chrome Extension" },
  "mcp_tool_call":            { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Forward MCP tool call to extension or HTTP endpoint" },
  "mcp_tool_result":          { direction: "c2s", handler: "lib/project-mcp.js", description: "Return MCP tool result from extension" },
  "mcp_tool_error":           { direction: "c2s", handler: "lib/project-mcp.js", description: "Return MCP tool error from extension" },
  "mcp_toggle_server":        { direction: "c2s", handler: "lib/project-mcp.js", description: "Toggle MCP server enabled state for this project" },
  "mcp_servers_state":        { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Broadcast MCP server list and enabled state to clients" },

  // -----------------------------------------------------------------------
  // Skills
  // -----------------------------------------------------------------------
  "skill_installed":          { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "A skill was installed at a commit, or why not (commit, warning, error)" },
  "skill_uninstalled":        { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Skill was uninstalled" },

  // -----------------------------------------------------------------------
  // DMs (direct messages — human-to-human in multi-user mode)
  // -----------------------------------------------------------------------
  "dm_list":                  { direction: "both", handler: "lib/server-dm.js", description: "Request (c2s) or receive (s2c) DM conversation list" },
  "dm_open":                  { direction: "c2s", handler: "lib/server-dm.js", description: "Open a DM conversation with a user" },
  "dm_history":               { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "DM conversation history" },
  "dm_send":                  { direction: "c2s", handler: "lib/server-dm.js", description: "Send a DM message" },
  "dm_message":               { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Incoming DM message" },
  "dm_typing":                { direction: "both", handler: "lib/server-dm.js", description: "DM typing indicator" },
  "dm_add_favorite":          { direction: "c2s", handler: "lib/server-dm.js", description: "Add a user to DM favorites" },
  "dm_remove_favorite":       { direction: "c2s", handler: "lib/server-dm.js", description: "Remove a user from DM favorites" },
  "dm_favorites_updated":     { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "DM favorites list updated" },

  // -----------------------------------------------------------------------
  // Loop (automated task runner)
  // -----------------------------------------------------------------------
  "loop_start":               { direction: "c2s", handler: "lib/project-loop.js", description: "Start the prepared loop; loopId, where the page names it, refuses the start when another one is there" },
  "loop_stop":                { direction: "c2s", handler: "lib/project-loop.js", description: "Stop the running loop" },
  "loop_available":           { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Loop configuration is available" },
  "loop_started":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Loop has started running" },
  "loop_iteration":           { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Loop iteration progress update" },
  "loop_judging":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Loop is running the judge step" },
  "loop_verdict":             { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Judge verdict for a loop iteration; the judge's reason is in it only for the loop's person and who may read the judge's session" },
  "loop_stopping":            { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Loop is in the process of stopping" },
  "loop_finished":            { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Loop has finished; each result is an iteration and its verdict" },
  "loop_error":               { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Loop error" },
  "loop_scheduled":           { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Loop was scheduled via cron" },
  "loop_rerun_started":       { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "A loop registry entry re-run has started" },
  "loop_message":             { direction: "c2s", handler: "lib/project-loop.js", description: "Queue a human message for delivery at the next loop iteration boundary" },
  "loop_message_error":       { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Loop message could not be queued (e.g. no loop running)" },
  "loop_pending_messages":    { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Current list of human messages queued for the next loop iteration" },

  // -----------------------------------------------------------------------
  // Loop registry (task schedule management)
  // -----------------------------------------------------------------------
  "loop_registry_list":       { direction: "c2s", handler: "lib/project-loop.js", description: "Request the loop registry list" },
  "loop_registry_update":     { direction: "c2s", handler: "lib/project-loop.js", description: "Update a loop registry entry" },
  "loop_registry_rename":     { direction: "c2s", handler: "lib/project-loop.js", description: "Rename a loop registry entry" },
  "loop_registry_remove":     { direction: "c2s", handler: "lib/project-loop.js", description: "Remove a loop registry entry" },
  "loop_registry_convert":    { direction: "c2s", handler: "lib/project-loop.js", description: "Convert a loop registry entry type" },
  "loop_registry_toggle":     { direction: "c2s", handler: "lib/project-loop.js", description: "Toggle a loop registry entry on/off" },
  "loop_registry_rerun":      { direction: "c2s", handler: "lib/project-loop.js", description: "Re-run a loop registry entry" },
  "loop_registry_files":      { direction: "c2s", handler: "lib/project-loop.js", description: "Request loop registry file contents (PROMPT.md / JUDGE.md)" },
  "loop_registry_files_content": { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Loop registry file contents (id, prompt, judge, settings, unreadable, links); sent to the connection that asked, and after a save to everybody with the permission for scheduled tasks (in os-users mode only to the connection that saved)" },
  "loop_text_confirm":        { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "os-users mode: asks the sender of a loop request to take on the loop's files (carries request with its formId, reason, fingerprint, prompt, judge, loopJson, unreadable, links); the page sends request again with seenText set to the fingerprint. Only this question, which shows all three files as text, hands on a fingerprint" },
  "loop_form_result":         { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Answer to the sender of a loop form (ralph_wizard_complete, schedule_create, loop_registry_update): { request, formId, ok, text }. The form sends formId with its request, and only the form with that id takes the answer" },
  "loop_registry_updated":    { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Broadcast: loop registry was updated" },
  "loop_registry_error":      { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Loop registry operation error" },
  "delete_loop_group":        { direction: "c2s", handler: "lib/project-loop.js", description: "Delete all sessions for a loop group" },

  // -----------------------------------------------------------------------
  // Schedules (hub-level)
  // -----------------------------------------------------------------------
  "schedule_create":          { direction: "c2s", handler: "lib/project-loop.js", description: "Create a new schedule" },
  "hub_schedules_list":            { direction: "c2s", handler: "lib/project-loop.js", description: "Request the hub schedules list" },
  "hub_schedules":                 { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Hub schedules list" },
  "hub_recent_sessions_list":      { direction: "c2s", handler: "lib/project-loop.js", description: "Request cross-project recent sessions for hub" },
  // lr-66c118: each session item now also carries ownerId (added alongside
  // isProcessing/unread) so the Home Hub Recent Sessions dot can render the
  // multi-user 'other' tone via activity-state.js, same as session_list.
  "hub_recent_sessions":           { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Cross-project recent sessions list for hub" },
  "schedule_run_started":     { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "A scheduled run has started" },
  "schedule_run_finished":    { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "A scheduled run has finished" },

  // -----------------------------------------------------------------------
  // Ralph (loop wizard / crafting)
  // -----------------------------------------------------------------------
  "ralph_wizard_complete":    { direction: "c2s", handler: "lib/project-loop.js", description: "Submit completed wizard data" },
  "ralph_wizard_cancel":      { direction: "c2s", handler: "lib/project-loop.js", description: "Discard the prepared loop, ending its agent's turn, and nothing else; loopId names the one meant" },
  "ralph_preview_files":      { direction: "c2s", handler: "lib/project-loop.js", description: "Request preview of loop files; the answer takes nothing on" },
  "ralph_cancel_crafting":    { direction: "c2s", handler: "lib/project-loop.js", description: "Discard the prepared loop and end the turn writing its files; loopId as for ralph_wizard_cancel" },
  "ralph_phase":              { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Current ralph wizard phase" },
  "ralph_crafting_started":   { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "File crafting session started" },
  "ralph_files_status":       { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Prompt/judge file readiness status" },
  "ralph_files_content":      { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Loop file contents (prompt and judge)" },

  // -----------------------------------------------------------------------
  // Agents (SDK catalog + project-local)
  // -----------------------------------------------------------------------
  "list_agents":              { direction: "c2s", handler: "lib/project-sessions-agents.js", description: "Request SDK agent catalog with favorites and recents" },
  "agents_list":              { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Full agent catalog with favorites and recents" },
  "toggle_agent_favorite":    { direction: "c2s", handler: "lib/project-sessions-agents.js", description: "Toggle an agent in/out of favorites" },
  "agent_favorite_toggled":   { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Favorite toggle confirmation" },
  "get_agents":               { direction: "c2s", handler: "lib/project-sessions-agents.js", description: "Request project-local agents from .claude/agents/ (lr-c1a2)" },
  "project_agents_list":      { direction: "s2c", handler: "lib/public/modules/app-messages.js", description: "Project-local agent list for @ mention dropdown (lr-c1a2)" }
};

module.exports = { schema: schema };

