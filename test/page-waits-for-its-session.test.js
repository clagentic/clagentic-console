"use strict";
// Every place on the server that can move a connected page to another session.
// A page holds back what acts on a session from the frame that asks for the move,
// so a new place has to say which frame that is.

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var dom = require("./fake-dom-prompt-cards");

var LIB = path.join(__dirname, "..", "lib");
var MOVE = /\b(switchSession|createSession|resumeSession)\(|_clagenticActiveSession = (?!null)/;
var NOT_A_CALL = /^\s*(\/\/|\*|\/\*)|\bfunction\b/;

// [file, the line that moves, how often, the frame that begins the wait, or why none does]
var PLACES = [
  ["project-connection.js", "active = sm.createSession(autoOpts, ws);", 1, "a new connection"],
  ["project-connection.js", "ws._clagenticActiveSession = active.localId;", 1, "a new connection"],
  ["project-loop.js", "var session = sm.createSession(person ? personSession(person) : undefined, ws);", 1, "none: a loop's next round"],
  ["project-prompt-responses.js", "var newSession = sm.createSession(Object.assign(carriedSessionSettings(session), {", 1, "none: a plan approved with a cleared context"],
  ["project-sessions.js", "var newSess = sm.createSession(sessionOpts, ws);", 1, "new_session"],
  ["project-sessions.js", "ws._clagenticActiveSession = newSess.localId;", 1, "new_session"],
  ["project-sessions.js", "ws._clagenticActiveSession = resumed.localId;", 1, "resume_session"],
  ["project-sessions.js", "ws._clagenticActiveSession = msg.id;", 1, "switch_session"],
  ["project-sessions.js", "sm.switchSession(msg.id, ws, hydrateImageRefs);", 1, "switch_session"],
  ["project-sessions.js", "sm.switchSession(session.localId, ws, hydrateImageRefs);", 1, "none: a rewind shows the same session again"],
  ["project-sessions.js", "var forked = sm.createSession(Object.assign({ cliSessionId: result.sessionId }, copyOpts), ws);", 1, "fork_session"],
  ["project-sessions.js", "sm.switchSession(forked.localId, ws, hydrateImageRefs);", 1, "fork_session"],
  ["project-sessions.js", "var forked = sm.resumeSession(result.sessionId, Object.assign({ history: history || [], title: forkTitle, fork: true }, copyOpts), ws);", 1, "fork_session"],
  ["project-sessions.js", "ws._clagenticActiveSession = forked.localId;", 1, "fork_session"],
  ["project-sessions.js", "sm.switchSession(session.localId, page, hydrateImageRefs, true);", 1, "none: a rewind shows the session again to its other pages"],
  ["session-input.js", "var sess = sm.createSession(created);", 1, "moves no page: activate is false"],
  ["session-resume.js", "var session = sm.resumeSession(cliSessionId, Object.assign(resumeOpts, extra), ws);", 1, "resume_session; injected input moves no page"],
  ["sessions.js", "switchSession(localId, targetWs);", 1, "the frame of its caller: createSession"],
  ["sessions.js", "targetWs._clagenticActiveSession = localId;", 1, "the frame of its caller: switchSession"],
  ["sessions.js", "ws._clagenticActiveSession = localId;", 1, "the frame of its caller: switchSession for every page"],
  ["sessions.js", "createSession(user ? { ownerId: user.id } : null, targetWs);", 1, "delete_session, bulk_delete_sessions"],
  ["sessions.js", "if (remaining.length > 0) switchSession(remaining[remaining.length - 1], targetWs);", 1, "delete_session, bulk_delete_sessions"],
  ["sessions.js", "switchSession(existing.localId, targetWs);", 1, "resume_session"],
  ["sessions.js", "if (!(opts && opts.activate === false)) switchSession(localId, targetWs);", 1, "resume_session"],
  ["sessions.js", "createSession();", 1, "the start of the console, before any page"],
];

// The login's own createSession is a sign-in, not a conversation.
function serverFiles() {
  return fs.readdirSync(LIB).filter(function (name) { return /\.js$/.test(name) && !/^(server|users)/.test(name); });
}

test("every place that moves a page is named with the frame that begins the wait", function () {
  var found = {};
  serverFiles().forEach(function (name) {
    fs.readFileSync(path.join(LIB, name), "utf8").split("\n").forEach(function (line) {
      if (!MOVE.test(line) || NOT_A_CALL.test(line)) return;
      var key = name + " | " + line.trim();
      found[key] = (found[key] || 0) + 1;
    });
  });
  var named = {};
  PLACES.forEach(function (row) { named[row[0] + " | " + row[1]] = row[2]; });
  assert.deepEqual(found, named);
});

// The page's side: from a press that asks for another session, and from every new
// connection, it waits until the server names the session.
async function page() {
  var store = await import(dom.moduleUrl("store.js"));
  store.createStore({ activeSessionId: 1 });
  var wsRef = await import(dom.moduleUrl("ws-ref.js"));
  wsRef.waitForConnection();
  var env = { wsRef: wsRef, anew: 0 };
  env.press = function (frame) { wsRef.noteAsking(JSON.stringify(frame), function () { env.anew++; }); };
  env.named = function (id) { store.store.set({ activeSessionId: id }); wsRef.heard(id); };
  env.named(1);
  return env;
}
var TO_2 = { type: "switch_session", id: 2 };
var NEW = { type: "new_session" };

var WAITS = [
  { name: "a new connection waits for the server's word, with no set time", run: function (p, tick) { p.wsRef.waitForConnection(); tick(600000); }, waiting: true, anew: 0 },
  { name: "a new connection is free once a session is named, whatever its number", run: function (p) { p.wsRef.waitForConnection(); p.named(41); }, waiting: false },
  { name: "a press with no word: nothing before the set time", run: function (p, tick) { p.press(TO_2); tick(7999); }, waiting: true, anew: 0 },
  { name: "a press with no word: one new connection after the set time", run: function (p, tick) { p.press(TO_2); tick(10000); tick(600000); }, waiting: true, anew: 1 },
  { name: "no second new connection, however long the word on the new one takes", run: function (p, tick) { p.press(TO_2); tick(10000); p.wsRef.waitForConnection(); tick(600000); }, waiting: true, anew: 1 },
  { name: "an answered press makes no new connection", run: function (p, tick) { p.press(TO_2); p.named(2); tick(600000); }, waiting: false, anew: 0 },
  { name: "a refused new session is freed by the new connection", run: function (p, tick) { p.press(NEW); tick(10000); p.wsRef.waitForConnection(); p.named(1); }, waiting: false, anew: 1 },
  { name: "a resume waits", run: function (p) { p.press({ type: "resume_session", cliSessionId: "c" }); }, waiting: true },
  { name: "a resume is free at the session named", run: function (p) { p.press({ type: "resume_session", cliSessionId: "c" }); p.named(7); }, waiting: false },
  { name: "a fork waits", run: function (p) { p.press({ type: "fork_session", uuid: "u" }); }, waiting: true },
  { name: "the session shown already, pressed again", run: function (p) { p.press({ type: "switch_session", id: 1 }); p.named(1); }, waiting: false },
  { name: "another session named meanwhile does not end the wait", run: function (p) { p.press(TO_2); p.named(9); }, waiting: true },
  { name: "two presses: not free at the first answer", run: function (p) { p.press(TO_2); p.press({ type: "switch_session", id: 3 }); p.named(2); }, waiting: true },
  { name: "two presses: free at the last answer", run: function (p) { p.press(TO_2); p.press({ type: "switch_session", id: 3 }); p.named(2); p.named(3); }, waiting: false },
  { name: "a switch then a new session: not free at the first answer", run: function (p) { p.press(TO_2); p.press(NEW); p.named(2); }, waiting: true },
  { name: "a switch then a new session: free at the second", run: function (p) { p.press(TO_2); p.press(NEW); p.named(2); p.named(8); }, waiting: false },
  { name: "deleting the session on screen", run: function (p) { p.press({ type: "delete_session", id: 1 }); }, waiting: true },
  { name: "deleting the session on screen among others", run: function (p) { p.press({ type: "bulk_delete_sessions", sessionIds: [5, 1] }); }, waiting: true },
  { name: "deleting another session", run: function (p) { p.press({ type: "delete_session", id: 5 }); p.press({ type: "bulk_delete_sessions", sessionIds: [5, 6] }); }, waiting: false },
  { name: "a frame that asks for no other session", run: function (p) { [{ type: "message", text: "switch_session" }, { type: "rename_session", id: 1 }, { type: "set_session_visibility", sessionId: 1 }, { type: "take_over_session", localId: 1 }, { type: "rewind_execute", uuid: "u" }].forEach(p.press); }, waiting: false },
];

WAITS.forEach(function (row) {
  test(row.name, async function (t) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    var p = await page();
    row.run(p, function (ms) { t.mock.timers.tick(ms); });
    assert.equal(p.wsRef.isWaiting(), row.waiting);
    if (row.anew !== undefined) assert.equal(p.anew, row.anew);
    // Clears the set time while the mocked timers that hold it are still installed.
    p.wsRef.waitForConnection();
  });
});

test("every frame named above for a place that moves a page begins the wait", async function () {
  var p = await page();
  var frames = PLACES.map(function (row) { return row[3]; }).filter(function (why) { return !/^(none|moves no page|the frame of|the start|a new connection)/.test(why); });
  frames.join(", ").split(/[,;] /).filter(function (type) { return /^[a-z_]+$/.test(type); }).forEach(function (type) {
    p.named(1);
    p.press({ type: type, id: 1, sessionIds: [1] });
    assert.equal(p.wsRef.isWaiting(), true, type);
  });
});

// Every kind a page can send: held while it waits, known and not held, or not
// concerned with the session on screen.
var HELD = "message shell schedule_message loop_message user_mention stop";
// Each acts on the session on screen and goes out during the wait.
var NOT_HELD = "set_vendor set_model set_permission_mode set_effort set_betas set_thinking set_codex_approval set_codex_sandbox set_codex_websearch set_session_prompt_expiry " +
  "context_sources_save rewind_preview rewind_execute fork_session cancel_queued_message send_now_queued_message send_scheduled_now cancel_scheduled_message " +
  "stop_task stop_all_tasks input_sync cursor_move cursor_leave text_select session_mcp_request session_extensibility_request";
var NOT_CONCERNED = [
  // names what it acts on
  "switch_session delete_session rename_session archive_session unarchive_session set_session_bookmark set_session_keep_alive reorder_session_bookmarks bulk_delete_sessions resume_session set_session_visibility set_session_prompt_reminders revoke_session_grant prompt_response permission_response ask_user_response elicitation_response take_over_session queued_message_ack extension_result mcp_tool_result mcp_tool_error activity_ack",
  // reads and changes nothing
  "search_sessions search_session_content list_cli_sessions load_more_history list_session_grants list_subagents get_subagent_messages scheduled_input_list_request process_stats",
  // starts a session of its own
  "new_session",
  // another project, or all of them
  "mark_cross_project_read browse_dir add_project create_project clone_project create_worktree remove_project_check remove_project reorder_projects set_project_title set_project_icon set_project_preferred_agent set_project_folder rename_project_folder set_folder_icon rename_custom_icon transfer_project_owner schedule_move",
  // project or server setting
  "set_user_shell_settings build_update_decline restart_for_build_update set_server_default_model set_project_default_model set_server_default_mode set_permission_settings set_project_default_mode set_server_default_effort set_project_default_effort set_server_default_betas set_project_default_betas set_server_default_thinking set_project_default_thinking set_server_default_codex_approval set_server_default_codex_sandbox set_server_default_codex_websearch set_project_default_codex_approval set_project_default_codex_sandbox set_project_default_codex_websearch set_server_default_agent_feature set_project_default_agent_feature recheck_vendors set_prompt_expiry_settings notification_prefs_set notification_prefs_migrate push_subscribe set_update_channel check_update update_now get_daemon_config set_keep_awake set_image_retention set_mem_available_threshold set_tokens_per_mb_headroom set_prompt_reminders set_outbound_retention_days shutdown_server restart_server kill_process mcp_servers_available mcp_toggle_server",
  // files, terminals and notes
  "fs_list fs_search fs_read fs_write fs_delete fs_rename fs_mkdir fs_upload fs_watch fs_unwatch fs_file_history fs_git_diff fs_file_at instructions_list instructions_read instructions_write get_project_env set_project_env get_idle_compaction set_idle_compaction read_global_claude_md write_global_claude_md get_shared_env set_shared_env term_create term_attach term_detach term_input term_resize term_close term_rename note_create note_update note_delete note_list_request note_bring_front",
  // the browser extension
  "browser_tab_list clay_ext_command",
  // direct messages and the team
  "dm_list dm_open dm_send dm_typing dm_add_favorite dm_remove_favorite team_request_state team_traffic_request agent_roster_request agent_avatar_set list_agents toggle_agent_favorite get_agents",
  // the project's loop and schedules
  "loop_start loop_stop loop_registry_list loop_registry_update loop_registry_rename loop_registry_remove loop_registry_convert loop_registry_toggle loop_registry_rerun loop_registry_files delete_loop_group schedule_create hub_schedules_list hub_recent_sessions_list ralph_wizard_complete ralph_wizard_cancel ralph_preview_files ralph_cancel_crafting",
].join(" ");
// Sent by the page, and not in the schema.
var UNLISTED = ["set_vendor", "user_mention"];

test("every kind a page can send is in exactly one of the three lists", function () {
  var schema = require("../lib/ws-schema").schema;
  var sent = Object.keys(schema).filter(function (type) { return schema[type].direction !== "s2c"; }).concat(UNLISTED.filter(function (type) { return !schema[type]; }));
  var named = [HELD, NOT_HELD, NOT_CONCERNED].join(" ").split(" ");
  assert.deepEqual(sent.filter(function (type) { return named.indexOf(type) === -1; }), [], "in no list");
  assert.deepEqual(named.filter(function (type, i) { return named.indexOf(type) !== i; }), [], "in two lists");
  assert.deepEqual(named.filter(function (type) { return sent.indexOf(type) === -1; }), [], "unknown to the schema");
});

var ANSWERS = [
  { name: "a refused press before an answered one does not keep the page waiting", run: function (p) { p.press(NEW); p.press(TO_2); p.named(2); }, waiting: false },
  { name: "one answer does not count for two presses of the same session", run: function (p) { p.press({ type: "switch_session", id: 5 }); p.press({ type: "switch_session", id: 6 }); p.press({ type: "switch_session", id: 5 }); p.named(5); }, waiting: true },
];

ANSWERS.forEach(function (row) {
  test(row.name, async function (t) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    var p = await page();
    row.run(p);
    assert.equal(p.wsRef.isWaiting(), row.waiting);
    p.wsRef.waitForConnection();
  });
});
