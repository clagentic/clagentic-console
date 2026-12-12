var path = require("path");
var fs = require("fs");
var { promptsFor } = require("./prompt-registry");
var { putOwn } = require("./prompt-kinds/codecs");
var { isKnownVendor } = require("./yoke");
var { INITIATORS } = require("./turn-initiator");
var { createWsHandlers: createScheduledInputHandlers } = require("./scheduled-input/ws");
var { createWsHandlers: createTeamTrafficHandlers } = require("./team-traffic-ws");
var { createWsHandlers: createAgentRosterHandlers } = require("./agent-roster-ws");
var { stampRecord } = require("./injected-sender");
var promptSource = require("./prompt-source");
var queuedChat = require("./queued-chat");

// How long after a cancel the SDK answered false to an idle session waits for the
// agent to take the message before reporting it dropped.
var UNCONFIRMED_GRACE_MS = 10000;

/**
 * Attach user-message handler and remaining small handlers
 * (sticky notes, terminals, context sources, browser extension,
 *  scheduled tasks gate, loop delegation, schedule_message,
 *  and the main "message" dispatch) to a project context.
 *
 * ctx fields:
 *   cwd, slug, isMate, osUsers,
 *   sm, sdk, nm, tm,
 *   send, sendTo, sendToSession, sendToSessionOthers,
 *   clients, opts,
 *   usersModule, matesModule,
 *   getSessionForWs, getLinuxUserForSession, ensureProjectAccessForSession, getOsUserInfoForWs,
 *   hydrateImageRefs, saveImageFile, imagesDir,
 *   onProcessingChanged, onSessionDone,
 *   _loop              - { handleLoopMessage: fn(ws, msg) }
 *   browserState       - { _browserTabList, _extensionWs } (mutable refs)
 *   sendExtensionCommandAny, requestTabContext,
 *   startFileWatch, stopFileWatch,
 *   scheduledInput     - the scheduled-input service (null in a bare harness)
 *   loadContextSources, saveContextSources,
 *   digestDmTurn,
 *   adapter            - YOKE adapter instance
 */
// lr-62157d: code-point-aware truncation to a max length. Plain
// String#substring/slice indexes by UTF-16 code unit, so a cut that lands
// inside a surrogate pair (e.g. most emoji, many CJK supplementary-plane
// characters) produces a lone unpaired surrogate — renders as a broken/
// replacement glyph. Array.from(str) iterates a string by Unicode code
// point (correctly reassembling surrogate pairs), so slicing the resulting
// array and rejoining never splits one. BOBBIE fnd (PR #406 review):
// pasted content is now a title source (see deriveProvisionalTitle below),
// and pasted text is far more likely to contain emoji/CJK than a typed
// first line, making this newly reachable in a way it wasn't before. No
// existing helper for this in the codebase (every other truncation call
// site uses plain substring — out of scope here, this is a minimal fix
// for the newly-reachable path only, not a codebase-wide truncation sweep).
function truncateCodePointSafe(str, maxLen) {
  var codePoints = Array.from(str);
  if (codePoints.length <= maxLen) return str;
  return codePoints.slice(0, maxLen).join("");
}

// lr-62157d: pure helper — derives the FIRST-message provisional title
// (before any turn has completed / before the CLI has written its own title).
// Prefers real message text; falls back to the first paste when text is
// empty (a >=500-char paste is diverted server-side into msg.pastes[] with
// msg.text empty by the client's paste-chip handling — see input.js — so
// msg.text alone previously always fell through to the "Image" literal for
// a text paste, not just a genuine image-only message). "Image" is reserved
// for the case where neither text nor a paste is present. Whitespace is
// collapsed before truncating since pastes are commonly multi-line and an
// un-normalized 50-char slice renders as a broken sidebar entry.
// Exported as _test_deriveProvisionalTitle (see codex.js's
// _test_resolveTitleModel for the established convention) so this is
// directly unit-testable without constructing the full WS message handler.
function deriveProvisionalTitle(msg) {
  var source = msg && msg.text;
  if (!source && msg && msg.pastes && msg.pastes.length > 0) {
    source = msg.pastes[0];
  }
  // PEACHES fnd-439007: msg is raw client-controlled WS JSON with no
  // server-side schema validation (see project-connection.js's bare
  // JSON.parse) — the bundled browser client only ever sends strings in
  // pastes[] (input.js's paste handler pushes p.text, always a string), but
  // nothing enforces that for an arbitrary WS client. A non-string entry
  // (e.g. an object) must not reach .replace(), which only exists on
  // strings — fall through to the "Image" literal instead, exactly the case
  // it was originally written for.
  var collapsed = typeof source === "string"
    ? truncateCodePointSafe(source.replace(/\s+/g, " ").trim(), 50)
    : "";
  return collapsed || "Image";
}

function attachUserMessage(ctx) {
  var cwd = ctx.cwd;
  var slug = ctx.slug;
  var osUsers = ctx.osUsers;

  var sm = ctx.sm;
  var sdk = ctx.sdk;
  var nm = ctx.nm;
  var tm = ctx.tm;

  var send = ctx.send;
  var sendTo = ctx.sendTo;
  var sendToSession = ctx.sendToSession;
  var sendToSessionOthers = ctx.sendToSessionOthers;

  var clients = ctx.clients;
  var opts = ctx.opts;

  var usersModule = ctx.usersModule;

  var getSessionForWs = ctx.getSessionForWs;
  var getLinuxUserForSession = ctx.getLinuxUserForSession;
  var ensureProjectAccessForSession = ctx.ensureProjectAccessForSession;
  var getOsUserInfoForWs = ctx.getOsUserInfoForWs;

  var hydrateImageRefs = ctx.hydrateImageRefs;
  var saveImageFile = ctx.saveImageFile;
  var imagesDir = ctx.imagesDir;

  var onProcessingChanged = ctx.onProcessingChanged;

  var _loop = ctx._loop;
  var browserState = ctx.browserState;

  // Without a binding to the sockets commands were sent to, nothing may answer.
  var mayAnswerExtensionCommand = ctx.mayAnswerExtensionCommand || function () { return false; };
  var sendExtensionCommandAny = ctx.sendExtensionCommandAny;
  var requestTabContext = ctx.requestTabContext;

  var loadContextSources = ctx.loadContextSources;
  var saveContextSources = ctx.saveContextSources;

  var scheduledInput = createScheduledInputHandlers({
    slug: slug,
    service: ctx.scheduledInput || null,
    getSessionForWs: getSessionForWs,
    sendTo: sendTo,
  });

  var teamTraffic = createTeamTrafficHandlers({ service: ctx.teamTraffic || null, sendTo: sendTo });
  var agentRoster = createAgentRosterHandlers({ service: ctx.agentRoster || null, sendTo: sendTo });

  // --------------- Terminal list broadcast ---------------

  // Each client only sees their own terminals — send filtered term_list messages individually.
  function broadcastTermList() {
    for (var bws of clients) {
      if (bws.readyState === 1) {
        sendTo(bws, { type: "term_list", terminals: tm.list(bws) });
      }
    }
  }

  // --------------- Sticky notes ---------------

  function syncNotesKnowledge() {
    // No-op stub (mate-only feature, lr-316f)
  }

  // --------------- Main handler ---------------

  function handleUserMessage(ws, msg) {
    // --- Sticky notes ---
    if (msg.type === "note_create") {
      var note = nm.create(msg);
      if (note) {
        send({ type: "note_created", note: note });
        syncNotesKnowledge();
      }
      return true;
    }

    if (msg.type === "note_update") {
      if (!msg.id) return true;
      var updated = nm.update(msg.id, msg);
      if (updated) {
        send({ type: "note_updated", note: updated });
        if (msg.text !== undefined || msg.hidden !== undefined) syncNotesKnowledge();
      }
      return true;
    }

    if (msg.type === "note_delete") {
      if (!msg.id) return true;
      if (nm.remove(msg.id)) {
        send({ type: "note_deleted", id: msg.id });
        syncNotesKnowledge();
      }
      return true;
    }

    if (msg.type === "note_list_request") {
      sendTo(ws, { type: "notes_list", notes: nm.list() });
      return true;
    }

    if (msg.type === "note_bring_front") {
      if (!msg.id) return true;
      var front = nm.bringToFront(msg.id);
      if (front) send({ type: "note_updated", note: front });
      return true;
    }

    // --- Web terminal ---
    if (msg.type === "term_create") {
      if (ws._clagenticUser) {
        var termPerms = usersModule.getEffectivePermissions(ws._clagenticUser, osUsers);
        if (!termPerms.terminal) {
          sendTo(ws, { type: "term_error", error: "Terminal access is not permitted" });
          return true;
        }
      }
      var t;
      try {
        t = tm.create(msg.cols || 80, msg.rows || 24, getOsUserInfoForWs(ws), ws);
      } catch (e) {
        // A refused identity or a spawn refusal (OS_GROUPS_UNAVAILABLE) is
        // answered with its named reason; no terminal starts as the daemon.
        if (!e || typeof e.code !== "string" || e.code.indexOf("OS_") !== 0) throw e;
        sendTo(ws, { type: "term_error", error: e.message });
        return true;
      }
      if (!t) {
        sendTo(ws, { type: "term_error", error: "Cannot create terminal (node-pty not available or limit reached)" });
        return true;
      }
      tm.attach(t.id, ws);
      broadcastTermList();
      var created = { type: "term_created", id: t.id };
      if (typeof msg.requestId === "string" && msg.requestId.length <= 64) created.requestId = msg.requestId;
      sendTo(ws, created);
      return true;
    }

    if (msg.type === "term_attach") {
      if (msg.id) {
        var attached = tm.attach(msg.id, ws);
        if (!attached) {
          sendTo(ws, { type: "term_error", error: "Terminal not found or access denied" });
        }
      }
      return true;
    }

    if (msg.type === "term_detach") {
      if (msg.id) tm.detach(msg.id, ws);
      return true;
    }

    if (msg.type === "term_input") {
      if (msg.id) tm.write(msg.id, msg.data, ws);
      return true;
    }

    if (msg.type === "term_resize") {
      if (msg.id && msg.cols > 0 && msg.rows > 0) {
        tm.resize(msg.id, msg.cols, msg.rows, ws);
      }
      return true;
    }

    if (msg.type === "term_close") {
      if (msg.id) {
        tm.close(msg.id, ws);
        broadcastTermList();
        // Remove closed terminal from context sources
        // The session through the shared primitive, so one this connection
        // can no longer read counts as none.
        var _termSession = getSessionForWs(ws);
        var _termSessionId = _termSession ? _termSession.localId : null;
        var saved = loadContextSources(slug, _termSessionId);
        var termKey = "term:" + msg.id;
        var filtered = saved.filter(function(id) { return id !== termKey; });
        if (filtered.length !== saved.length) {
          saveContextSources(slug, _termSessionId, filtered);
          // The state belongs to that session: its readers get it, or only
          // the closing connection when none is bound.
          var _termState = { type: "context_sources_state", active: filtered };
          if (_termSession) sendToSession(_termSession.localId, _termState);
          else sendTo(ws, _termState);
        }
      }
      return true;
    }

    if (msg.type === "term_rename") {
      if (msg.id && msg.title) {
        tm.rename(msg.id, msg.title, ws);
        broadcastTermList();
      }
      return true;
    }

    // --- Context Sources ---
    if (msg.type === "context_sources_save") {
      var activeIds = msg.active || [];
      // In multi-user mode, strip any term:N IDs the caller does not own.
      // This prevents User B from saving A's terminal into their context and
      // reading A's scrollback on the next message via getScrollback.
      activeIds = activeIds.filter(function(srcId) {
        if (!srcId.startsWith("term:")) return true;
        var tid = parseInt(srcId.split(":")[1], 10);
        return tm.getScrollback(tid, ws) !== null;
      });
      var _saveSession = getSessionForWs(ws);
      var _saveSessionId = _saveSession ? _saveSession.localId : null;
      saveContextSources(slug, _saveSessionId, activeIds);
      return true;
    }

    // --- Browser Extension ---
    if (msg.type === "browser_tab_list") {
      browserState._extensionWs = ws; // Track which client has the extension
      if (msg.extensionId) browserState._extensionId = msg.extensionId;
      var tabs = Array.isArray(msg.tabs) ? msg.tabs : [];
      // Updated in place: the list is shared with the HTTP bridge, and its keys
      // are tab ids from the client, so it is a prototype-less map filled only
      // from entries that carry a numeric id.
      var tabList = browserState._browserTabList;
      Object.keys(tabList).forEach(function (staleId) { delete tabList[staleId]; });
      for (var bti = 0; bti < tabs.length; bti++) {
        var tab = tabs[bti];
        if (!tab || typeof tab !== "object" || typeof tab.id !== "number" || !isFinite(tab.id)) continue;
        putOwn(tabList, String(tab.id), tab);
      }
      return true;
    }

    // Only the socket a command was sent to can answer it: any other
    // authenticated client's extension_result is ignored.
    if (msg.type === "extension_result") {
      if (!mayAnswerExtensionCommand(msg.requestId, ws)) return true;
      promptsFor(sm).respond(msg.requestId, { result: msg.result }, { kinds: ["extension"], source: promptSource.fromWs(ws) });
      return true;
    }

    // --- Scheduled tasks permission gate ---
    if (msg.type === "loop_start" || msg.type === "loop_stop" || msg.type === "loop_registry_files" ||
        msg.type === "loop_registry_save_files" || msg.type === "loop_registry_list" ||
        msg.type === "loop_registry_update" || msg.type === "loop_registry_rename" ||
        msg.type === "loop_registry_remove" || msg.type === "loop_registry_convert" ||
        msg.type === "loop_registry_toggle" || msg.type === "loop_registry_rerun" ||
        msg.type === "schedule_create" || msg.type === "schedule_move") {
      if (ws._clagenticUser) {
        var schPerms = usersModule.getEffectivePermissions(ws._clagenticUser, osUsers);
        if (!schPerms.scheduledTasks) {
          sendTo(ws, { type: "error", text: "Scheduled tasks access is not permitted" });
          return true;
        }
      }
    }

    // --- Loop message delegation (project-loop.js) ---
    if (_loop.handleLoopMessage(ws, msg)) return true;

    // --- Scheduled input: the clock button and the scheduled-message bubble ---
    if (scheduledInput.handle(ws, msg)) return true;

    // --- Team view: agent-to-agent traffic through the console (read-only) ---
    if (teamTraffic.handle(ws, msg)) return true;
    if (agentRoster.handle(ws, msg)) return true;

    // --- Withdraw a chat message that has not been taken into the turn yet ---
    if (msg.type === "cancel_queued_message") {
      handleCancelQueued(ws, msg);
      return true;
    }

    // --- A page restored dropped chat text to its composer ---
    if (msg.type === "queued_message_ack") {
      handleQueuedAck(ws, msg);
      return true;
    }

    // --- Send now on a chat message already with the agent ---
    if (msg.type === "send_now_queued_message") {
      handleSendNowQueued(ws, msg);
      return true;
    }

    if (msg.type !== "message") return false;
    if (!msg.text && (!msg.images || msg.images.length === 0) && (!msg.pastes || msg.pastes.length === 0)) return true;

    var session = getSessionForWs(ws);
    if (!session) {
      // lr-5450ef: this used to be a bare `return true` — the message was
      // silently swallowed with no feedback to the sender whatsoever (not
      // even a server log line), the same silence-to-UI failure class as
      // the pendingMessages buffering fixed alongside this in sdk-bridge.js.
      // getSessionForWs returning null here means the client's websocket
      // has no session bound to it (e.g. stale/detached client, session
      // deleted from under it) — surface that instead of pretending the
      // message was handled.
      console.error("[project-user-message] Dropping user message: no session bound to this websocket (slug=" + slug + ")");
      sendTo(ws, { type: "error", text: "Clagentic: Console couldn't find your session — try reloading." });
      return true;
    }

    // Bind vendor to session on first message (if not already set)
    if (!session.vendor && isKnownVendor(msg.vendor)) {
      session.vendor = msg.vendor;
      sm.saveSessionFile(session);
      sm.broadcastSessionList();
    }

    // Backfill ownerId for legacy sessions restored without one (multi-user only)
    if (!session.ownerId && ws._clagenticUser) {
      session.ownerId = ws._clagenticUser.id;
      sm.saveSessionFile(session);
    }

    // Keep any pending scheduled message alive when user sends a regular message

    // The human initiator is what marks an entry as the operator's own: this is
    // the one place the authenticated browser composer's text is recorded.
    // A page that minted an id for the message gets it back on the delivery
    // event; the same id is the message's uuid at the agent (stampRecord keeps
    // an id already set).
    var clientMessageId = queuedChat.isMessageId(msg.messageId) ? msg.messageId : null;
    var userMsg2 = stampRecord({ type: "user_message", text: msg.text || "", initiator: INITIATORS.HUMAN });
    if (clientMessageId) userMsg2.messageId = clientMessageId;
    // Send-now into a running turn the agent can steer: the record is written
    // once, after the steer outcome is known, and carries the mid-turn mark only
    // when the message reached the running turn. Every other path records at once.
    var steerNow = msg.sendNow === true && session.isProcessing === true && sdk.canSteer(session);
    // Attach sender info for multi-user attribution (backward-compatible: old clients ignore these)
    if (ws._clagenticUser) {
      userMsg2.from = ws._clagenticUser.id;
      userMsg2.fromName = ws._clagenticUser.displayName || ws._clagenticUser.username || "";
    }
    var savedImagePaths = [];
    if (msg.images && msg.images.length > 0) {
      userMsg2.imageCount = msg.images.length;
      // Save images as files, store URL references in history
      var imageRefs = [];
      for (var imgIdx = 0; imgIdx < msg.images.length; imgIdx++) {
        var img = msg.images[imgIdx];
        var savedName = saveImageFile(img.mediaType, img.data, getLinuxUserForSession(session));
        if (savedName) {
          imageRefs.push({ mediaType: img.mediaType, file: savedName });
          savedImagePaths.push(path.join(imagesDir, savedName));
        }
      }
      if (imageRefs.length > 0) {
        userMsg2.imageRefs = imageRefs;
      }
    }
    if (msg.pastes && msg.pastes.length > 0) {
      userMsg2.pastes = msg.pastes;
    }
    if (!userMsg2._ts) userMsg2._ts = Date.now();
    // lr-2ea2a7: routes through the shared history-cap helper (see grep-guard
    // test) instead of pushing directly.
    var recorded = false;
    function recordUserMessage() {
      if (recorded) return;
      recorded = true;
      sm.recordHistoryEntry(session, userMsg2, true);
      sm.appendToSessionFile(session, userMsg2);
      sendToSessionOthers(ws, session.localId, hydrateImageRefs(userMsg2));
    }
    // Chat pushed into a running turn on an agent that can withdraw it is
    // recorded when the agent takes it in (and only then), so a message that is
    // cancelled before that leaves no trace in the conversation.
    var trackQueued = !steerNow && clientMessageId !== null && session.isProcessing === true &&
      typeof sdk.canCancelQueued === "function" && sdk.canCancelQueued(session);
    if (!steerNow && !trackQueued) recordUserMessage();
    // The page drew this message as queued: what ends that is said once, here,
    // for every path on which the message is not tracked as queued.
    function announceDelivered() {
      if (clientMessageId) sendTo(ws, { type: "message_delivered", messageId: clientMessageId });
    }

    if (!session.title) {
      session.title = deriveProvisionalTitle(msg);
      // This is only a provisional title — session-ai-title.js replaces it
      // once the CLI has written its own title, as long as the user hasn't
      // manually renamed the session since.
      session.titleProvisional = true;
      sm.saveSessionFile(session);
      sm.broadcastSessionList();
      // The session's own agent is told the first-line title only when it takes it
      // as its own title (capability provisionalTitleSync).
      if (session.cliSessionId) {
        sdk.renameVendorSession(session, session.title, { provisional: true }).catch(function(e) {
          console.error("[project] SDK renameSession failed:", e.message);
        });
      }
    }

    var fullText = msg.text || "";
    // Prepend saved image paths so Claude can copy/save them
    if (savedImagePaths.length > 0) {
      var imgPathLines = savedImagePaths.map(function (p) { return "[Uploaded image: " + p + "]"; }).join("\n");
      fullText = imgPathLines + (fullText ? "\n" + fullText : "");
    }
    if (msg.pastes && msg.pastes.length > 0) {
      for (var pi = 0; pi < msg.pastes.length; pi++) {
        if (fullText) fullText += "\n\n";
        fullText += msg.pastes[pi];
      }
    }

    // Inject pending @mention context so the current agent sees the exchange
    if (session.pendingMentionContexts && session.pendingMentionContexts.length > 0) {
      var mentionPrefix = session.pendingMentionContexts.join("\n\n");
      session.pendingMentionContexts = [];
      fullText = mentionPrefix + "\n\n" + fullText;
    }

    // Inject active terminal context sources (delta only: send new output since last message)
    var TERM_CONTEXT_MAX = 8192; // 8KB max per terminal per message
    var TERM_HEAD_SIZE = 2048;   // keep first 2KB for error context
    var TERM_TAIL_SIZE = 6144;   // keep last 6KB for recent state
    var ctxSources = loadContextSources(slug, session.localId);
    if (ctxSources.length > 0) {
      if (!session._termContextCursors) session._termContextCursors = {};
      var termContextParts = [];
      for (var ci = 0; ci < ctxSources.length; ci++) {
        var srcId = ctxSources[ci];
        if (srcId.startsWith("term:")) {
          var termId = parseInt(srcId.split(":")[1], 10);
          var sb = tm.getScrollback(termId, ws);
          if (sb) {
            var lastCursor;
            if (termId in session._termContextCursors) {
              lastCursor = session._termContextCursors[termId];
              // Terminal was recycled (closed and reopened with same ID) -- reset cursor
              if (lastCursor > sb.totalBytesWritten) lastCursor = 0;
            } else {
              // First time seeing this terminal -- include last 8KB (what user can see now)
              lastCursor = Math.max(0, sb.totalBytesWritten - TERM_CONTEXT_MAX);
            }
            var newBytes = sb.totalBytesWritten - lastCursor;
            session._termContextCursors[termId] = sb.totalBytesWritten;
            if (newBytes <= 0) continue;
            // Build timestamped delta from chunks
            var deltaChunks = [];
            var bytePos = sb.bufferStart;
            for (var chunkIdx = 0; chunkIdx < sb.chunks.length; chunkIdx++) {
              var chunk = sb.chunks[chunkIdx];
              var chunkEnd = bytePos + chunk.data.length;
              if (chunkEnd > lastCursor) {
                // This chunk has new content
                var chunkData = chunk.data;
                if (bytePos < lastCursor) {
                  // Partial chunk: only the part after lastCursor
                  chunkData = chunkData.slice(lastCursor - bytePos);
                }
                deltaChunks.push({ ts: chunk.ts, data: chunkData });
              }
              bytePos = chunkEnd;
            }
            if (deltaChunks.length === 0) continue;
            // Format with timestamps: group by second to avoid excessive timestamps
            var lines = [];
            var lastTimeSec = 0;
            for (var di = 0; di < deltaChunks.length; di++) {
              var dc = deltaChunks[di];
              var cleaned = dc.data.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
              if (!cleaned) continue;
              var timeSec = Math.floor(dc.ts / 1000);
              if (timeSec !== lastTimeSec) {
                var d = new Date(dc.ts);
                var timeStr = d.toTimeString().slice(0, 8); // HH:MM:SS
                lines.push("[" + timeStr + "] " + cleaned);
                lastTimeSec = timeSec;
              } else {
                lines.push(cleaned);
              }
            }
            var delta = lines.join("").trim();
            if (!delta) continue;
            var termInfo = tm.list(ws).find(function(t) { return t.id === termId; });
            var termTitle = termInfo ? termInfo.title : "Terminal " + termId;
            var header;
            if (delta.length > TERM_CONTEXT_MAX) {
              var head = delta.slice(0, TERM_HEAD_SIZE);
              var tail = delta.slice(-TERM_TAIL_SIZE);
              var omittedBytes = delta.length - TERM_HEAD_SIZE - TERM_TAIL_SIZE;
              var omittedLines = delta.slice(TERM_HEAD_SIZE, delta.length - TERM_TAIL_SIZE).split("\n").length;
              delta = head + "\n\n... (" + omittedLines + " lines / " + Math.round(omittedBytes / 1024) + "KB omitted) ...\n\n" + tail;
              header = "[New terminal output from " + termTitle + " (large output, head+tail shown)]";
            } else {
              header = "[New terminal output from " + termTitle + "]";
            }
            termContextParts.push(header + "\n```\n" + delta + "\n```");
          }
        }
      }
      if (termContextParts.length > 0) {
        fullText = termContextParts.join("\n\n") + "\n\n" + fullText;
      }
    }

    // Collect browser tab context (async: requires round-trip to client extension)
    var _browserTabList = browserState._browserTabList;
    var tabSources = ctxSources.filter(function(id) {
      if (!id.startsWith("tab:")) return false;
      // Only include tabs that currently exist in the browser
      var tid = parseInt(id.split(":")[1], 10);
      return !!_browserTabList[tid];
    });

    function dispatchToSdk(finalText) {
      if (!session.isProcessing) {
        recordUserMessage(); // a steer-now whose turn ended while the context was gathered is a plain send
        session.isProcessing = true;
        onProcessingChanged();
        session.sentToolResults = {};
        announceDelivered();
        sendToSession(session.localId, { type: "status", status: "processing" });
        if (!session.queryInstance && (!session.worker || session.messageQueue !== "worker")) {
          // No active query (or worker idle between queries): start a new query
          session._queryStartTs = Date.now();
          console.log("[PERF] project.js: startQuery called, localId=" + session.localId + " t=0ms");
          sdk.startQuery(session, finalText, msg.images, ensureProjectAccessForSession(session), INITIATORS.HUMAN, userMsg2.messageId);
        } else {
          sdk.pushMessage(session, finalText, msg.images, INITIATORS.HUMAN, userMsg2.messageId);
        }
      } else if (steerNow) {
        sdk.steerMessage(session, finalText, msg.images, INITIATORS.HUMAN, userMsg2.messageId).then(null, function (err) {
          console.error("[project-user-message] steer failed:", err && err.message);
          return { steered: false, reason: "unconfirmed" };
        }).then(function (result) {
          var steered = !!(result && result.steered);
          if (steered) userMsg2.sentMidTurn = true;
          recordUserMessage();
          if (steered) return;
          // Not delivered into the turn. The record above is unmarked. Queued
          // means it runs next turn; unconfirmed means it may already have landed,
          // so it is not sent again and the user decides whether to resend.
          sendToSession(session.localId, {
            type: "diagnostic",
            severity: "info",
            source: "send-now",
            message: result && result.reason === "unconfirmed"
              ? "Clagentic: Console could not confirm this message reached the running turn. It was not queued again, so resend it if it did not arrive."
              : "The turn finished before this message could be sent into it, so it was queued for the next turn.",
          });
        });
      } else {
        if (trackQueued) {
          // Carried on the dropped and cancelled replies: a page that no longer
          // holds its queued item (a session switch, a reload) still gets the text back.
          var restore = {
            text: msg.text || "",
            pastes: Array.isArray(msg.pastes) ? msg.pastes.filter(function (p) { return typeof p === "string"; }) : [],
            imageCount: Array.isArray(msg.images) ? msg.images.length : 0,
          };
          queuedChat.register(session, clientMessageId, {
            onDelivered: function () {
              recordUserMessage();
              sendToSession(session.localId, { type: "message_delivered", messageId: clientMessageId });
              sm.saveSessionFile(session);
            },
            onDropped: function (cause) {
              // Kept with the session until a page acknowledges it (queued_message_ack):
              // a viewer's socket can close before the frame or its ack arrives, and the
              // text goes out again on every show until then.
              queuedChat.park(session, clientMessageId, restore, cause);
              sendToSession(session.localId, Object.assign({ type: "queued_message_cancelled", messageId: clientMessageId, result: "dropped", cause: cause, sessionId: session.localId }, restore));
              sm.saveSessionFile(session);
            },
            onUnconfirmed: function () {
              sendToSession(session.localId, { type: "queued_message_cancelled", messageId: clientMessageId, result: "pending" });
              settleWhenIdle(session, clientMessageId);
            },
          }, restore, session.queryInstance);
          // Written down before the agent can answer: a daemon that dies now still
          // knows what was waiting.
          sm.saveSessionFile(session);
        } else {
          announceDelivered();
        }
        sdk.pushMessage(session, finalText, msg.images, INITIATORS.HUMAN, userMsg2.messageId);
      }
      sm.broadcastSessionList();
    }

    if (tabSources.length > 0) {
      // Request tab context from all active browser tab sources
      var tabPromises = tabSources.map(function(srcId) {
        var tabId = parseInt(srcId.split(":")[1], 10);
        return requestTabContext(tabId);
      });
      Promise.all(tabPromises).then(function(results) {
        var tabContextParts = [];
        var screenshotImages = [];

        for (var ti = 0; ti < results.length; ti++) {
          if (!results[ti]) continue;
          var tabId2 = parseInt(tabSources[ti].split(":")[1], 10);
          var tabInfo = _browserTabList[tabId2];
          var tabLabel = tabInfo ? (tabInfo.title || tabInfo.url || "Tab " + tabId2) : "Tab " + tabId2;
          var r = results[ti];
          var parts = [];

          // Console logs
          if (r.console && r.console.logs) {
            try {
              var logs = typeof r.console.logs === "string" ? JSON.parse(r.console.logs) : r.console.logs;
              if (logs && logs.length > 0) {
                var logLines = [];
                var logSlice = logs.slice(-50);
                for (var li = 0; li < logSlice.length; li++) {
                  var entry = logSlice[li];
                  var ts = entry.ts ? new Date(entry.ts).toTimeString().slice(0, 8) : "";
                  var lvl = (entry.level || "log").toUpperCase();
                  logLines.push("[" + ts + " " + lvl + "] " + (entry.text || ""));
                }
                parts.push("Console:\n" + logLines.join("\n"));
              }
            } catch (e) {
              // ignore parse errors
            }
          }

          // Network requests
          if (r.network && r.network.network) {
            try {
              var netLog = typeof r.network.network === "string" ? JSON.parse(r.network.network) : r.network.network;
              if (netLog && netLog.length > 0) {
                var netLines = [];
                var netSlice = netLog.slice(-30);
                for (var ni = 0; ni < netSlice.length; ni++) {
                  var req = netSlice[ni];
                  var line = (req.method || "GET") + " " + (req.url || "") + " " + (req.status || 0) + " " + (req.duration || 0) + "ms";
                  if (req.error) line += " [" + req.error + "]";
                  netLines.push(line);
                }
                parts.push("Network (last " + netSlice.length + " requests):\n" + netLines.join("\n"));
              }
            } catch (e) {
              // ignore parse errors
            }
          }

          // Page text (from tab_page_text command)
          if (r.pageText && (r.pageText.text || r.pageText.value)) {
            var pageContent = r.pageText.text || r.pageText.value;
            if (pageContent.length > 0) {
              if (pageContent.length > 32768) {
                pageContent = pageContent.substring(0, 32768) + "\n... (truncated)";
              }
              parts.push("Page text:\n" + pageContent);
            }
          }

          // Screenshot -- save to disk and add to images for SDK
          if (r.screenshot && r.screenshot.image) {
            try {
              var screenshotData = r.screenshot.image;
              var screenshotName = saveImageFile("image/png", screenshotData, getLinuxUserForSession(session));
              if (screenshotName) {
                var screenshotPath = path.join(imagesDir, screenshotName);
                // Add to images array for SDK multimodal
                screenshotImages.push({
                  mediaType: "image/png",
                  data: screenshotData,
                  file: screenshotName,
                  tabTitle: tabLabel,
                  tabUrl: tabInfo ? tabInfo.url : "",
                  tabFavIconUrl: tabInfo ? tabInfo.favIconUrl : ""
                });
                parts.push("[Screenshot saved: " + screenshotPath + "]");
              }
            } catch (e) {
              // ignore screenshot save errors
            }
          }

          if (r.console && r.console.error) {
            parts.push("(Console error: " + r.console.error + ")");
          }
          if (r.network && r.network.error) {
            parts.push("(Network error: " + r.network.error + ")");
          }

          if (parts.length > 0) {
            tabContextParts.push("[Browser tab: " + tabLabel + "]\n" + parts.join("\n\n"));
          }
        }

        if (tabContextParts.length > 0) {
          fullText = "[The following browser tab data is automatically attached as context sources. Do NOT call browser_read_page, browser_console, browser_network, or browser_screenshot for these tabs -- the data is already here.]\n\n" +
            tabContextParts.join("\n\n---\n\n") + "\n\n" + fullText;
        }

        // If screenshots were captured, send context preview cards and add to SDK images
        if (screenshotImages.length > 0) {
          if (!msg.images) msg.images = [];
          for (var si = 0; si < screenshotImages.length; si++) {
            var ss = screenshotImages[si];
            // Save context_preview to history so it restores on session load
            var previewEntry = {
              type: "context_preview",
              tab: {
                title: ss.tabTitle || "",
                url: ss.tabUrl || "",
                favIconUrl: ss.tabFavIconUrl || "",
                screenshotFile: ss.file
              }
            };
            // lr-2ea2a7: routes through the shared history-cap helper (see
            // grep-guard test) instead of pushing directly.
            // Note (lr-f940): this push is not paired with appendToSessionFile
            // (unlike every other .history.push site in this file), so pass
            // persisted=false — sm.saveSessionFile()'s historyMatchesDisk()
            // length check below will detect the mismatch and still do a
            // full rewrite, exactly as before this fix.
            sm.recordHistoryEntry(session, previewEntry, false);
            // Send context card to all clients
            sendToSession(session.localId, {
              type: "context_preview",
              tab: {
                title: ss.tabTitle || "",
                url: ss.tabUrl || "",
                favIconUrl: ss.tabFavIconUrl || "",
                screenshotUrl: "/p/" + slug + "/images/" + ss.file
              }
            });
            // Add to SDK images for multimodal
            msg.images.push({ mediaType: ss.mediaType, data: ss.data });
          }
          sm.saveSessionFile(session);
        }

        dispatchToSdk(fullText);
      });
    } else {
      dispatchToSdk(fullText);
    }

    return true;
  }

  // A cancel the agent answered false to ends delivered (a frame names it),
  // closed (its query closes) or here: after a grace period with no turn running
  // nothing is left to take it, so it is dropped with its text. While a turn
  // runs it is left alone, since the agent may run the message as the next turn,
  // and is looked at again after another grace period.
  // Each unconfirmed message has one deadline, armed when it first becomes
  // unconfirmed. A cancel resent while it waits does not move it, so a client
  // that keeps cancelling cannot hold the text indefinitely, and a message put in
  // doubt later gets its own full grace period.
  var idleTimers = new WeakMap();
  function settleWhenIdle(session, messageId) {
    var armed = idleTimers.get(session);
    if (!armed) { armed = new Map(); idleTimers.set(session, armed); }
    if (armed.has(messageId)) return;
    var timer = setTimeout(function () {
      armed.delete(messageId);
      queuedChat.settleIdle(session, !!session.isProcessing, [messageId]);
      if (queuedChat.hasUnconfirmed(session, [messageId])) settleWhenIdle(session, messageId);
    }, UNCONFIRMED_GRACE_MS);
    if (timer && typeof timer.unref === "function") timer.unref();
    armed.set(messageId, timer);
  }

  // A page asks to withdraw a chat message it drew as queued. The answer is
  // "cancelled" (the agent dropped it; it is never delivered), "already_delivered"
  // (it was already consumed, or it is not tracked: the page keeps the message),
  // "pending" (the agent did not drop it from its queue and does not say whether
  // it runs: it stays queued until delivered, or is reported dropped with its
  // text), or "unsupported" when this agent cannot withdraw one.
  function handleCancelQueued(ws, msg) {
    var session = getSessionForWs(ws);
    var id = msg.messageId;
    if (!session || !queuedChat.isMessageId(id)) return;
    function reply(result, extra) {
      sendTo(ws, Object.assign({ type: "queued_message_cancelled", messageId: id, result: result }, extra || {}));
    }
    if (typeof sdk.canCancelQueued !== "function" || !sdk.canCancelQueued(session)) {
      reply("unsupported");
      return;
    }
    var restore = queuedChat.restoreOf(session, id);
    var wantsText = msg.wantsText === true;
    queuedChat.cancel(session, id, function (messageId) {
      return sdk.cancelQueuedMessage(session, messageId);
    }).then(function (result) {
      // The text goes only to a withdrawal that wants it back; it names its session so
      // a page that has since switched away does not restore it into another composer.
      reply(result, result === "cancelled" && wantsText && restore ? Object.assign({ sessionId: session.localId }, restore) : null);
      // Edit and take-back want the text back in the composer. The page's socket can
      // close before this reply arrives and the entry is already gone, so the text is
      // kept like a dropped hand-back until the page acknowledges it. A plain Cancel
      // discards its text and keeps nothing.
      if (result === "cancelled" && wantsText && restore) queuedChat.park(session, id, restore, "cancelled");
      if (result === "cancelled") {
        // Another page may have drawn the same item (a reload, a second tab): it
        // drops it. No text goes with this, so it puts nothing in its composer.
        sendToSessionOthers(ws, session.localId, { type: "queued_message_cancelled", messageId: id, result: "cancelled" });
        sm.saveSessionFile(session);
      }
      if (result === "pending") settleWhenIdle(session, id);
    }, function (err) {
      console.error("[project-user-message] cancel of a queued message failed:", err && err.message);
      reply("error", { message: (err && err.message) || "The agent did not answer." });
    });
  }

  // A page presses Send now on a chat item drawn as queued. The message was
  // pushed into the agent's input when it was sent, so nothing is pushed again:
  // the running turn is interrupted with the agent's queue kept and the message
  // runs as the next input (queued-chat.js decides what the interrupt receipt
  // means). The answer, queued_message_send_now, is "requested" (the item is
  // drawn as sending on every page of the session), "already_delivered" (the
  // message is not tracked: delivered, cancelled or unknown), "no_turn" (nothing
  // runs, so nothing was interrupted), "missed" (the agent no longer holds the
  // message: it is handed back through queued_message_cancelled, never re-pushed),
  // "unsupported" or "error".
  function handleSendNowQueued(ws, msg) {
    var session = getSessionForWs(ws);
    var id = msg.messageId;
    if (!session || !queuedChat.isMessageId(id)) return;
    function reply(result, extra) {
      sendTo(ws, Object.assign({ type: "queued_message_send_now", messageId: id, result: result }, extra || {}));
    }
    if (typeof sdk.canCancelQueued !== "function" || !sdk.canCancelQueued(session) || typeof sdk.interruptKeepingQueued !== "function") {
      reply("unsupported");
      return;
    }
    queuedChat.requestSendNow(session, id, {
      turnRunning: !!session.isProcessing,
      liveOwner: session.queryInstance,
      interrupt: function () { return sdk.interruptKeepingQueued(session); },
    }).then(function (result) {
      reply(result);
      if (result === "requested") sendToSessionOthers(ws, session.localId, { type: "queued_message_send_now", messageId: id, result: "requested" });
    }, function (err) {
      console.error("[project-user-message] send-now interrupt failed:", err && err.message);
      var failure = { message: (err && err.message) || "The agent did not answer." };
      reply("error", failure);
      // A page that was shown while the interrupt was in flight drew the item as
      // sending from the server's mark; the mark is cleared, so it hears it too.
      sendToSessionOthers(ws, session.localId, Object.assign({ type: "queued_message_send_now", messageId: id, result: "error" }, failure));
    });
  }

  // A page restored dropped text to its composer and says so: the server keeps a
  // dropped hand-back until then, so a socket that closes first loses nothing.
  // Everything in the frame is untrusted: only the first ACK_MAX_IDS entries are
  // read, a malformed or unknown id changes nothing, and nothing is thrown.
  function handleQueuedAck(ws, msg) {
    var session = getSessionForWs(ws);
    if (!session || !Array.isArray(msg.messageIds)) return;
    if (queuedChat.acknowledge(session, msg.messageIds).length > 0) sm.saveSessionFile(session);
  }

  return {
    handleUserMessage: handleUserMessage,
  };
}

module.exports = { attachUserMessage: attachUserMessage, _test_deriveProvisionalTitle: deriveProvisionalTitle };

