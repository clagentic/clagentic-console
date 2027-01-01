import { iconHtml, refreshIcons } from './icons.js';
import { setRewindMode, isRewindMode, rewindGate } from './rewind.js';
import { renderPicker as renderContextPicker } from './context-sources.js';
import { checkForMention, showMentionMenu, hideMentionMenu, isMentionMenuVisible, mentionMenuKeydown, setMentionAtIdx, parseMentionFromInput, clearMentionState, stickyReapplyMention, sendUserMention, renderUserMention, removeMentionChip } from './mention.js';
import { initAtAgents, showAgentMenu, hideAgentMenu, isAgentMenuActive, agentMenuKeydown, requestProjectAgents } from './at-agents.js';
import { openInputList, closeInputList } from './input-list-menu.js';
import { store } from './store.js';
import { registerDraftComposer, keepDraft, receivedDraft, changeKeptDraft } from './composer-drafts.js';
import { escapeHtml } from './escape-html.js';
import { paletteCommands, matchSlashCommands, slashItemHtml } from './slash-palette.js';
import { showOverlay } from './overlay.js';
import { sendWsQuiet, isWaiting, noteRefused } from './ws-ref.js';
import { showToast } from './utils.js';
import { getScheduleDelayMs, getArmedSchedule, setArmedSchedule, canArmScheduledInput, getScheduledInputs } from './rate-limit-state.js';
import { createSchedulePanel } from './schedule-panel.js';
import { scheduleMessageFor, specLabel, specTitle } from './schedule-time.js';
import { sendScheduledNow, cancelScheduledInput } from './scheduled-input-actions.js';
import { currentSendNowState, isSendNowKey, isMacPlatform, initSendLongPress } from './send-now.js';
import { shellCommandFrom } from './shell-line.js';
import { isShellModeOn, isShellPending, hasQueuedChat, sendShellCommand, queueShellCommand, isTurnRunning, queueChatMessage, flushQueuedChat, restoreSetAsideDraft, registerComposer, registerChatSender, runQueuedShellNext, takeBackLastQueued, registerFrameSender, registerSocketProbe, registerDeliveredRenderer, chatQueuesWithAgent, trackSentChat, dropSentChat, newMessageId } from './user-shell.js';
import { needsTakeover, holdForTakeover, holdsForTakeover, noteSentMessage, registerTakeoverComposer } from './session-takeover.js';

var ctx;

// --- State ---
var pendingImages = []; // [{data: base64, mediaType: "image/png"}]
var pendingPastes = []; // [{text: string, preview: string}]
var pendingFiles = []; // [{name: string, path: string}]
var uploadingCount = 0;
var slashActiveIdx = -1;
var slashFiltered = [];
var isComposing = false;
var isRemoteInput = false;
// lr-0827ba: schedule-delay arming is per-session state, owned by
// rate-limit-state.js and keyed by the currently active session (not a bare
// module-scoped variable — that was the root cause of arming in one project
// silently overwriting another project's armed state, since the SPA never
// reloads the page on project switch).
var _showArmedScheduleFn = null; // set by initInput: paints the clock button
var _schedulePanel = null; // set by initInput
var slashMenuBound = false;
// Matches the slide-down of #input-more-sheet.closing in css/input.css.
var INPUT_MORE_EXIT_MS = 250;

function currentSessionId() {
  return store.get('activeSessionId');
}

export function hasSendableContent() {
  return !!(
    (ctx && ctx.inputEl && ctx.inputEl.value.trim()) ||
    pendingPastes.length > 0 ||
    pendingImages.length > 0 ||
    pendingFiles.length > 0
  );
}

// Returns the armed schedule delay for the currently active session (0 = no
// schedule armed). Pass an explicit sessionId to check a session other than
// the active one (e.g. redrawing on switch-in).
export function getScheduleDelay(sessionId) {
  return getScheduleDelayMs(sessionId === undefined ? currentSessionId() : sessionId);
}

// Arms (or disarms, with null) what the next typed message of a session is
// scheduled as: { kind: "once", delayMs | atMs } or { kind: "recurring",
// everyMs, untilMs | count }. Only touches the visible schedule button when
// sessionId is the currently focused session — arming a background session
// (e.g. a rate-limit hit in a project the user isn't looking at) must not
// repaint the UI for whatever session IS focused (lr-0827ba).
export function setArmedScheduleForSession(sessionId, spec) {
  setArmedSchedule(sessionId, spec);
  if (sessionId === currentSessionId() && _showArmedScheduleFn) _showArmedScheduleFn(spec);
}

// Arms (or disarms, with ms=0) an "in N minutes" delay for a specific session.
export function setScheduleDelayForSession(sessionId, ms) {
  setArmedScheduleForSession(sessionId, ms > 0 ? { kind: "once", delayMs: ms } : null);
}

// Arms (or disarms, with ms=0) the schedule delay for the currently active
// session and updates the visible button state.
export function setScheduleDelayMs(ms) {
  setScheduleDelayForSession(currentSessionId(), ms);
}

// Redraws the schedule button to reflect a session's already-armed delay
// without re-triggering any arm/disarm side effects — used when switching
// back into a session that has a background-armed schedule (lr-0827ba).
export function restoreScheduleDelayUi() {
  if (_showArmedScheduleFn) _showArmedScheduleFn(getArmedSchedule(currentSessionId()));
}

export function clearScheduleDelayForSession(sessionId) {
  setArmedSchedule(sessionId, null);
  if (sessionId !== currentSessionId()) return;
  if (_showArmedScheduleFn) { _showArmedScheduleFn(null); return; }
  var btn = document.getElementById("schedule-btn");
  if (btn) {
    btn.classList.remove("schedule-active", "schedule-expanded");
    var lbl = btn.querySelector(".schedule-delay-label");
    if (lbl) lbl.remove();
    btn.title = "Schedule message";
  }
}

export function clearScheduleDelay() {
  clearScheduleDelayForSession(currentSessionId());
}

// Recomputes the button from the on-screen session's own list of scheduled
// inputs. The button always opens the panel, also at the cap, because the
// panel is where a queued input is cancelled or sent now; at the cap only the
// panel's Schedule control is off (see schedule-panel.js). The button just says
// so in its tooltip.
export function refreshScheduleControls() {
  var btn = document.getElementById("schedule-btn");
  if (btn) {
    btn.disabled = false;
    btn.style.opacity = "";
    btn.style.pointerEvents = "";
    if (btn.classList) btn.classList.toggle("schedule-at-cap", !canArmScheduledInput(currentSessionId()));
  }
  if (_schedulePanel) _schedulePanel.refresh();
}

export var builtinCommands = [
  // Core CLI built-in commands (handled by the Claude CLI itself, not user skills)
  { name: "bug", desc: "Submit a bug report" },
  { name: "clear", desc: "Clear conversation history and start fresh" },
  { name: "compact", desc: "Compact conversation with optional summary focus" },
  { name: "context", desc: "Context window usage" },
  { name: "doctor", desc: "Check Claude Code installation health" },
  { name: "help", desc: "Get help and list available commands" },
  { name: "init", desc: "Initialize a project with a CLAUDE.md guide file" },
  { name: "login", desc: "Switch Anthropic accounts" },
  { name: "logout", desc: "Log out from Anthropic account" },
  { name: "memory", desc: "Edit Claude's memory files" },
  { name: "review", desc: "Review a pull request" },
  { name: "rewind", desc: "Toggle rewind mode" },
  { name: "status", desc: "Process status and resource usage" },
  { name: "usage", desc: "Show usage statistics and costs" },
  { name: "vim", desc: "Enter vim mode for input" },
  // Note: skills/workflows shipped with the CLI (code-review, workflow, loop, etc.)
  // are intentionally NOT listed here — they are discovered dynamically via
  // sdk-skill-discovery and sdk-workflow-discovery and will appear with real
  // descriptions through the slash_commands WS message (lr-7d8d, lr-7bd3, lr-1c7f).
  // Adding them here would filter them OUT of the dynamic discovery path.
];

// --- Send ---
// Whether the composer holds a ! command line that would be sent as a command.
function draftIsShellLine() {
  var attached = pendingFiles.length > 0 || pendingImages.length > 0;
  var pastes = pendingPastes.map(function (p) { return p.text; });
  return !attached && isShellModeOn() && shellCommandFrom(ctx.inputEl.value, pastes) !== null;
}

// Send-now (Ctrl/Cmd+Enter, or a long press of the send button on touch): the
// queued ! commands are set to run next (they still wait for a running turn),
// and the draft goes right away: into the running turn when the agent can take
// it, a normal send when no turn runs, and a stated refusal (the draft stays in
// the composer) when a turn runs on an agent that cannot take one. A ! draft
// is a command, which never goes into a turn: it queues like Enter.
export function sendNow() {
  runQueuedShellNext();
  if (!hasSendableContent()) return;
  if (draftIsShellLine()) { sendMessage(); return; }
  var st = currentSendNowState("chat");
  if (st.mode === "disabled") {
    ctx.addSystemMessage("Send now is unavailable: " + st.reason + " Use send to queue it for the next turn.", true);
    return;
  }
  sendMessage({ sendNow: st.mode === "steer" });
}

export function sendMessage(opts) {
  transmitComposer(opts);
  keepDraft();
}

function transmitComposer(opts) {
  // DM mode intercept: if in DM mode, route to DM handler instead
  if (ctx.isDmMode && ctx.isDmMode() && ctx.handleDmSend) {
    ctx.handleDmSend();
    return;
  }
  var text = ctx.inputEl.value.trim();
  var images = pendingImages.slice();
  if (!text && images.length === 0 && pendingPastes.length === 0 && pendingFiles.length === 0) return;
  if (uploadingCount > 0) return; // wait for uploads to finish
  if (isWaiting()) noteRefused();
  if (isWaiting()) return showToast("Waiting for the console. Your text was not sent and is still in the composer.", "warn");
  hideSlashMenu();
  hideAgentMenu();
  if (ctx.hideSuggestionChips) ctx.hideSuggestionChips();

  if (text === "/clear") {
    ctx.inputEl.value = "";
    clearPendingImages();
    autoResize();
    if (ctx.ws && ctx.connected) {
      ctx.ws.send(JSON.stringify({ type: "new_session" }));
    }
    return;
  }

  if (text === "/rewind") {
    ctx.inputEl.value = "";
    clearPendingImages();
    autoResize();
    var gate = rewindGate();
    if (!gate.enabled) {
      ctx.addSystemMessage(gate.reason, true);
    } else if (ctx.messageUuidMap().length === 0) {
      ctx.addSystemMessage("No rewind points available in this session.", true);
    } else {
      setRewindMode(!isRewindMode());
    }
    return;
  }

  if (text === "/context") {
    ctx.inputEl.value = "";
    clearPendingImages();
    autoResize();
    if (ctx.toggleContextPanel) ctx.toggleContextPanel();
    return;
  }

  if (text === "/usage") {
    ctx.inputEl.value = "";
    clearPendingImages();
    autoResize();
    if (ctx.toggleUsagePanel) ctx.toggleUsagePanel();
    return;
  }

  if (text === "/status") {
    ctx.inputEl.value = "";
    clearPendingImages();
    autoResize();
    if (ctx.toggleStatusPanel) ctx.toggleStatusPanel();
    return;
  }

  if (!ctx.connected) {
    ctx.addSystemMessage("Not connected — message not sent.", true);
    return;
  }

  // Check for @mention: if a user was selected, route to mention handler.
  var mention = parseMentionFromInput(text);
  if (mention && mention.kind === "user") {
    hideMentionMenu();
    if (ctx.hideSuggestionChips) ctx.hideSuggestionChips();
    var uMentionImages = pendingImages.slice();
    var uMentionPastes = pendingPastes.map(function (p) { return p.text; });
    var uMentionFiles = pendingFiles.slice();
    var uMentionText = mention.text;
    if (uMentionFiles.length > 0) {
      var uFilePaths = uMentionFiles.map(function (f) { return "[Uploaded file: " + f.path + "]"; }).join("\n");
      uMentionText = uMentionText ? uFilePaths + "\n\n" + uMentionText : uFilePaths;
    }
    // Optimistic local render so the sender sees their own message immediately.
    // The server uses sendToSessionOthers, so this tab does not get a duplicate echo.
    var myUserId = ctx.myUserId ? ctx.myUserId() : null;
    var myDisplayName = ctx.myDisplayName ? ctx.myDisplayName() : "Me";
    renderUserMention({
      from: myUserId,
      fromName: myDisplayName,
      targetUserId: mention.userId,
      targetName: mention.mateName,
      text: uMentionText,
      images: uMentionImages.length > 0 ? uMentionImages : null,
      pastes: uMentionPastes.length > 0 ? uMentionPastes : null,
    });
    sendUserMention(mention.userId, uMentionText, uMentionPastes, uMentionImages);
    ctx.inputEl.value = "";
    stickyReapplyMention();
    sendInputSync();
    clearPendingImages();
    autoResize();
    ctx.inputEl.focus();
    return;
  }

  // Prepend file paths to text
  var files = pendingFiles.slice();
  if (files.length > 0) {
    var filePaths = files.map(function (f) { return "[Uploaded file: " + f.path + "]"; }).join("\n");
    text = text ? filePaths + "\n\n" + text : filePaths;
  }

  var pastes = pendingPastes.map(function (p) { return p.text; });

  // lr-e31b: Viewing an active (non-crafting) loop iteration session — the
  // SDK input stream for that iteration is already closed (single-turn), so
  // the message cannot be injected live. Queue it server-side for delivery
  // at the next iteration boundary instead of sending a normal "message".
  // Images/pastes are not supported on this path (loop_message is text-only
  // server-side) — fold paste text into the message body, drop images.
  if (store.get("loopQueueMode")) {
    var queueText = text;
    if (pastes.length > 0) {
      queueText = queueText ? queueText + "\n\n" + pastes.join("\n\n") : pastes.join("\n\n");
    }
    if (!queueText) return;
    ctx.ws.send(JSON.stringify({ type: "loop_message", text: queueText }));
    ctx.addSystemMessage("Queued for the next loop iteration: " + queueText, false);
    ctx.inputEl.value = "";
    sendInputSync();
    clearPendingImages();
    autoResize();
    ctx.inputEl.focus();
    return;
  }

  // Scheduled input: the armed schedule (once or a repeat) takes this message.
  var _armedSchedule = getArmedSchedule(currentSessionId());
  if (_armedSchedule) {
    ctx.ws.send(JSON.stringify(scheduleMessageFor(_armedSchedule, text || "", Date.now())));
    clearScheduleDelay();
    ctx.inputEl.value = "";
    sendInputSync();
    clearPendingImages();
    autoResize();
    ctx.inputEl.focus();
    return;
  }

  // A line that starts with ! is a shell command, not a chat message: it goes as
  // its own request, which the server checks and answers with a result card. The
  // command is read from the composer as typed (only the ! and the whitespace
  // after it are dropped), followed by any collapsed pastes, which the server's
  // chat path would otherwise expand. Files or images keep it a chat message, and
  // so does the mode being off: the line is then sent as ordinary text.
  var hasAttachments = files.length > 0 || images.length > 0;
  var shellCommand = hasAttachments ? null : shellCommandFrom(ctx.inputEl.value, pastes);
  if (shellCommand !== null && isShellModeOn()) {
    // Held like native Claude Code does: a command typed during a turn, during
    // another command, or behind earlier unsent entries waits in the queue and
    // runs in order once the session is free.
    if (isTurnRunning() || isShellPending() || hasQueuedChat()) {
      queueShellCommand(shellCommand);
      flushQueuedChat();
      finishSend();
      return;
    }
    if (!sendShellCommand(shellCommand, transmitFrame)) {
      ctx.addSystemMessage("Not connected — command not sent.", true);
      return;
    }
    finishSend();
    return;
  }

  var steerNow = !!(opts && opts.sendNow);
  if (needsTakeover()) {
    holdForTakeover(heldChat(text, images, pastes, steerNow));
    return;
  }
  // Chat waits on the page, shown as queued, while a command of this session
  // runs, and behind any earlier message that is still unsent, so the order typed
  // is the order sent. Otherwise it is sent now; if that cannot be done it stays
  // in the composer.
  // A message sent now into the running turn does not wait behind queued ! lines:
  // they wait for the turn to end, and it goes into the turn at once.
  if (steerNow && isTurnRunning() && !isShellPending()) {
    if (!dispatchChat(text, images, pastes, steerNow)) {
      ctx.addSystemMessage("Not connected — message not sent.", true);
      return;
    }
  } else if (isShellPending() || hasQueuedChat()) {
    queueChatMessage({ text: text, images: images, pastes: pastes, steerNow: steerNow });
    flushQueuedChat();
  } else if (!dispatchChat(text, images, pastes, steerNow)) {
    ctx.addSystemMessage("Not connected — message not sent.", true);
    return;
  }

  finishSend();
}

// Clears the composer after a send and brings back a draft an Edit set aside.
function finishSend() {
  ctx.inputEl.value = "";
  sendInputSync();
  clearPendingImages();
  autoResize();
  ctx.inputEl.focus();
  restoreSetAsideDraft();
  // Input cleared — switch back to stop mode if still processing
  if ((ctx.processing || isShellPending()) && ctx.setSendBtnMode) {
    ctx.setSendBtnMode("stop");
  }
}

// Sends one frame; true only when the socket was open and took it. A frame that
// was not sent is never treated as sent by the caller.
function transmitFrame(payload) {
  var ws = ctx.ws;
  if (!ws || ws.readyState !== 1 || isWaiting() && /^(message|shell|stop)$/.test(payload.type)) return false;
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch (err) {
    console.warn("[input] could not send:", (err && err.message) || err);
    return false;
  }
}

// Sends a chat message and, only once it was sent, records it in the
// conversation, so a send that fails shows nothing twice when it is tried again.
function dispatchChat(text, images, pastes, steerNow) {
  var payload = chatFrame(text, images, pastes, steerNow);
  if (!transmitFrame(payload)) return false;
  noteSentMessage({ sendId: payload.sendId, messageId: payload.messageId, typed: text, images: images, pastes: pastes.map(pasteEntry) });
  chatSent(payload, text, images, pastes);
  return true;
}

function pasteEntry(text) {
  var preview = text.substring(0, 50).replace(/\n/g, " ");
  if (text.length > 50) preview += "...";
  return { text: text, preview: preview };
}

// A message for a session that belongs to nobody stays in the composer. What the
// composer holds once the session is the person's is sent as any other message.
function heldChat(text, images, pastes, steerNow) {
  return { payload: chatFrame(text, images, pastes, steerNow), deliver: sendHeld };
}

function sendHeld() {
  var why = ctx.isDmMode && ctx.isDmMode() ? "a direct message is open" :
    uploadingCount > 0 ? "a file is still uploading" : hasSendableContent() ? "" : "the composer is empty";
  if (why) ctx.addSystemMessage("Nothing was sent: " + why + ".", true);
  else sendMessage();
}

// What is attached, to be put back after a session switch has cleared it.
function keepAttachments() {
  var kept = { typed: "", images: pendingImages, pastes: pendingPastes };
  var files = pendingFiles;
  return function () {
    pendingFiles = files.concat(pendingFiles);
    // Behind a direct message the kept draft has the text and pastes already.
    if (store.get('dmMode')) pendingImages = kept.images.concat(pendingImages);
    else restoreComposer(kept);
  };
}

// Puts a message back beside what was typed or attached since, so neither is lost.
// In front of what is there, behind what `ahead` says was put back just before.
// Behind a direct message that is the kept draft of the session, not the composer.
function restoreComposer(sent, ahead) {
  if (store.get('dmMode')) {
    return changeKeptDraft(store.get('activeSessionId'), store.get('cliSessionId'), function (draft) { return putInFront(draft, sent, ahead); });
  }
  var field = { text: ctx.inputEl.value, pastes: pendingPastes };
  var back = putInFront(field, sent, ahead);
  ctx.inputEl.value = field.text;
  pendingPastes = field.pastes;
  renderInputPreviews();
  autoResize();
  keepDraft();
  return back;
}

// Text and pastes go into `into`, pictures beside the pending ones.
function putInFront(into, sent, ahead) {
  var value = into.text;
  var at = ahead && value.indexOf(ahead.typed) === 0 ? ahead : { typed: "", images: 0, pastes: 0 };
  into.text = [at.typed, sent.typed, value.slice(at.typed.length).replace(/^\n\n/, "")].filter(Boolean).join("\n\n");
  pendingImages = pendingImages.slice(0, at.images).concat(sent.images, pendingImages.slice(at.images));
  into.pastes = into.pastes.slice(0, at.pastes).concat(sent.pastes, into.pastes.slice(at.pastes));
  if (sent.images.length > 0) into.attached = true;
  return { typed: [at.typed, sent.typed].filter(Boolean).join("\n\n"), images: at.images + sent.images.length, pastes: at.pastes + sent.pastes.length };
}

// A message handed back by the server, its images fetched from where they are
// stored. Answers the number that could not be fetched, or null, with nothing
// restored, when the page has moved on to another session meanwhile.
function restoreMessage(text, pastes, images, stillShown) {
  return Promise.all(images.map(storedImage)).then(function (fetched) {
    if (!stillShown()) return null;
    var found = fetched.filter(Boolean);
    restoreComposer({ typed: text, images: found, pastes: pastes.map(pasteEntry) });
    return fetched.length - found.length;
  });
}

function storedImage(image) {
  return fetch(image.url).then(function (res) {
    if (!res.ok) return null;
    return res.blob().then(function (blob) {
      return new Promise(function (resolve) {
        var reader = new FileReader();
        reader.onload = function () { resolve({ mediaType: image.mediaType, data: String(reader.result).split(",")[1] }); };
        reader.onerror = function () { resolve(null); };
        reader.readAsDataURL(blob);
      });
    });
  }).catch(function () { return null; });
}

function chatFrame(text, images, pastes, steerNow) {
  // Names the message in the answer that holds it back (session_unowned).
  var payload = { type: "message", text: text || "", sendId: newMessageId() };
  if (steerNow) payload.sendNow = true;
  // Sent into a running turn, a message waits at the agent until it takes it in;
  // it is drawn as queued (with an id the server echoes back) until then. A
  // message sent now into the turn, or to an agent that cannot withdraw one, is
  // shown as sent, as it always was.
  var messageId = !steerNow && chatQueuesWithAgent() ? newMessageId() : null;
  if (messageId) payload.messageId = messageId;
  if (images.length > 0) {
    payload.images = images;
  }
  if (pastes.length > 0) {
    payload.pastes = pastes;
  }
  // Include selected vendor for session binding (server uses on first message)
  var _selVendor = store.get("currentVendor") || null;
  if (_selVendor) payload.vendor = _selVendor;
  return payload;
}

// The page's record of a chat message that went out.
function chatSent(payload, text, images, pastes) {
  ctx.currentMsgTs = Date.now();
  if (payload.messageId) {
    trackSentChat({ messageId: payload.messageId, text: text, images: images, pastes: pastes });
  } else {
    showSentMessage(text, images, pastes);
  }

  // Hide vendor toggle after first message (vendor is locked to this session)
  var _vtw2 = document.getElementById("vendor-toggle-wrap");
  if (_vtw2) { _vtw2.classList.remove("hidden"); _vtw2.classList.add("locked"); }
  store.set({ vendorSelectionLocked: false });
}

// Records a chat message in the conversation: when it was sent, or, for one that
// waited as queued, when the agent took it in.
function showSentMessage(text, images, pastes) {
  // Not marked here: whether the message reached the running turn is only known
  // to the server, which records the mark with the message.
  ctx.addUserMessage(text, images.length > 0 ? images : null, pastes.length > 0 ? pastes : null);

  // Show the working dots before the server responds: the one indicator.
  if (ctx.setActivity) {
    ctx.setActivity("thinking");
  }
}

var INPUT_MAX_HEIGHT = 120;
var INPUT_MIN_HEIGHT = 24; // matches #input's CSS min-height (input.css)
var autoResizeLastLines = 1;
var autoResizeAtMax = false; // true when last measured height hit INPUT_MAX_HEIGHT
var autoResizeSoftWrapTick = 0; // throttle the soft-wrap scrollHeight check
var autoResizeFrame = null;
var autoResizeLastGrowth = -1; // last value written to --input-growth, avoids redundant writes

// Publish how far the textarea has grown past its single-line height as a
// CSS var so #new-msg-btn (messages.css) can anchor above the composer
// instead of colliding with it when the composer expands (lr-4a3d). Runs
// through the same rAF-batched autoResize() path already used for typing,
// so this adds no extra observers/listeners.
function publishComposerGrowth(newH) {
  var growth = Math.max(0, newH - INPUT_MIN_HEIGHT);
  if (growth === autoResizeLastGrowth) return;
  autoResizeLastGrowth = growth;
  document.documentElement.style.setProperty("--input-growth", growth + "px");
}

// Reset the line-count cache so the next autoResize() always measures.
// Call before any situation where the textarea content is replaced externally
// (session switch, draft restore) to prevent the skip-guard from freezing
// the height at stale values.
export function resetAutoResize() {
  if (autoResizeFrame) {
    cancelAnimationFrame(autoResizeFrame);
    autoResizeFrame = null;
  }
  autoResizeLastLines = -1;
  autoResizeAtMax = false;
  autoResizeSoftWrapTick = 0;
  autoResizeLastGrowth = -1;
  publishComposerGrowth(INPUT_MIN_HEIGHT);
}

export function scheduleAutoResize() {
  if (autoResizeFrame) return;
  autoResizeFrame = requestAnimationFrame(function () {
    autoResizeFrame = null;
    autoResize();
  });
}

export function autoResize() {
  if (autoResizeFrame) {
    cancelAnimationFrame(autoResizeFrame);
    autoResizeFrame = null;
  }
  // Setting .value fires no input event, so text the page writes is caught here.
  if (ctx.inputEl.value && ctx.hideSuggestionChips) ctx.hideSuggestionChips();
  // Count newlines as a cheap proxy for whether height can have changed.
  // Avoids the forced synchronous layout (style=auto then scrollHeight read)
  // on every keypress when the line count hasn't changed — the main cause
  // of typing lag that worsens as the textarea fills up.
  //
  // Extra guard: if we already hit the height cap on the previous resize
  // and the line count has only stayed the same or grown, there is no
  // possible change in rendered height — skip the forced layout entirely.
  // This eliminates the reflow on backspace-within-a-capped-textarea where
  // each deletion decrements lines but the textarea stays at max height.
  //
  // Note: this proxy intentionally counts only hard newlines (\n). Visual
  // word-wrap does NOT increment the count, so autoResize() misses growth
  // caused purely by soft wrapping. This is acceptable on desktop where the
  // input is wide, but on narrow mobile viewports words wrap much earlier.
  // The fix: if scrollHeight already exceeds the current pixel height, treat
  // that as a line-count change regardless of the newline count. This catches
  // soft-wrap expansion without triggering a full reflow on every keypress.
  var val = ctx.inputEl.value;
  // Count newlines via indexOf — faster than char-by-char loop in JS engines
  // (avoids per-character bounds check overhead; O(n) but with lower constant).
  var lines = 1;
  var pos = 0;
  while ((pos = val.indexOf("\n", pos)) !== -1) { lines++; pos++; }

  // Fast path: line count unchanged and we're at max height — nothing to do.
  if (autoResizeAtMax && lines >= autoResizeLastLines) return;

  // Fast path: line count unchanged and not at max — check for soft-wrap
  // growth ONLY when the count stayed the same, to avoid a forced layout
  // on every keypress when lines are actively changing (the common case).
  if (lines === autoResizeLastLines) {
    // Soft-wrap check: reading scrollHeight forces a synchronous layout.
    // Throttle to every 16 calls so single-line typing pays this cost at
    // most once every ~16 keypresses rather than every keypress.
    autoResizeSoftWrapTick = (autoResizeSoftWrapTick + 1) % 16;
    if (autoResizeSoftWrapTick !== 0) return;
    var softWrapGrew = ctx.inputEl.scrollHeight > ctx.inputEl.offsetHeight + 2;
    if (!softWrapGrew) return;
  }

  autoResizeLastLines = lines;
  ctx.inputEl.style.height = "auto";
  var newH = Math.min(ctx.inputEl.scrollHeight, INPUT_MAX_HEIGHT);
  autoResizeAtMax = (newH >= INPUT_MAX_HEIGHT);
  ctx.inputEl.style.height = newH + "px";
  publishComposerGrowth(newH);
}

// --- File path extraction from clipboard ---
function extractFilePaths(cd) {
  var paths = [];

  // 1. Check text/uri-list for file:// URIs (Finder on some browsers)
  var uriList = cd.getData("text/uri-list");
  if (uriList) {
    var lines = uriList.split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim();
      if (line && !line.startsWith("#") && line.startsWith("file://")) {
        paths.push(decodeURIComponent(line.replace("file://", "")));
      }
    }
    if (paths.length > 0) return paths;
  }

  // 2. Check if text/plain looks like file path(s) while files are present
  //    (Finder Cmd+C puts filename in text/plain, Cmd+Option+C puts full path)
  if (cd.files && cd.files.length > 0) {
    var plainText = cd.getData("text/plain");
    if (plainText) {
      var textLines = plainText.split(/\r?\n/).filter(function (l) { return l.trim(); });
      for (var i = 0; i < textLines.length; i++) {
        var p = textLines[i].trim();
        if (p.startsWith("/") || p.startsWith("~")) {
          paths.push(p);
        }
      }
      if (paths.length > 0) return paths;
    }
    // 3. Fallback: files present but no path in text, use filenames
    for (var i = 0; i < cd.files.length; i++) {
      var f = cd.files[i];
      if (f.name && f.type.indexOf("image/") !== 0) {
        paths.push(f.name);
      }
    }
  }

  return paths;
}

// --- Insert text at cursor in textarea ---
function insertTextAtCursor(text) {
  var el = ctx.inputEl;
  el.focus();
  var start = el.selectionStart;
  var end = el.selectionEnd;
  var before = el.value.substring(0, start);
  var after = el.value.substring(end);
  // Add space before if cursor is right after non-space text
  if (before.length > 0 && before[before.length - 1] !== " " && before[before.length - 1] !== "\n") {
    text = " " + text;
  }
  el.value = before + text + after;
  el.selectionStart = el.selectionEnd = start + text.length;
  autoResize();
  sendInputSync();
}

// --- Image paste ---
function addPendingImage(dataUrl) {
  var commaIdx = dataUrl.indexOf(",");
  if (commaIdx === -1) return;
  var header = dataUrl.substring(0, commaIdx);
  var data = dataUrl.substring(commaIdx + 1);
  var typeMatch = header.match(/data:(image\/[^;,]+)/);
  if (!typeMatch || !data) return;
  pendingImages.push({ mediaType: typeMatch[1], data: data });
  renderInputPreviews();
}

function removePendingImage(idx) {
  pendingImages.splice(idx, 1);
  renderInputPreviews();
}

export function clearPendingImages() {
  pendingImages = [];
  pendingPastes = [];
  pendingFiles = [];
  renderInputPreviews();
}

function removePendingPaste(idx) {
  pendingPastes.splice(idx, 1);
  renderInputPreviews();
  keepDraft();
}

function removePendingFile(idx) {
  pendingFiles.splice(idx, 1);
  renderInputPreviews();
}

function renderInputPreviews() {
  var bar = ctx.imagePreviewBar;
  bar.innerHTML = "";
  if (pendingImages.length === 0 && pendingPastes.length === 0 && pendingFiles.length === 0 && uploadingCount === 0) {
    bar.classList.remove("visible");
    return;
  }
  bar.classList.add("visible");
  // Hide any ghost suggestion as soon as attached content appears — Enter
  // must not silently swallow the user's paste/image/file.
  if (ctx && ctx.hideSuggestionChips) ctx.hideSuggestionChips();

  // Image thumbnails
  for (var i = 0; i < pendingImages.length; i++) {
    (function (idx) {
      var wrap = document.createElement("div");
      wrap.className = "image-preview-thumb";
      var img = document.createElement("img");
      img.src = "data:" + pendingImages[idx].mediaType + ";base64," + pendingImages[idx].data;
      img.addEventListener("click", function () {
        if (ctx.showImageModal) ctx.showImageModal(this.src);
      });
      var removeBtn = document.createElement("button");
      removeBtn.className = "image-preview-remove";
      removeBtn.innerHTML = iconHtml("x");
      removeBtn.addEventListener("click", function () {
        removePendingImage(idx);
      });
      wrap.appendChild(img);
      wrap.appendChild(removeBtn);
      bar.appendChild(wrap);
    })(i);
  }

  // File chips
  for (var fi = 0; fi < pendingFiles.length; fi++) {
    (function (idx) {
      var chip = document.createElement("div");
      chip.className = "file-chip";
      var icon = document.createElement("span");
      icon.className = "file-chip-icon";
      icon.innerHTML = iconHtml("file");
      var nameSpan = document.createElement("span");
      nameSpan.className = "file-chip-name";
      nameSpan.textContent = pendingFiles[idx].name;
      var removeBtn = document.createElement("button");
      removeBtn.className = "file-chip-remove";
      removeBtn.innerHTML = iconHtml("x");
      removeBtn.addEventListener("click", function (e) {
        e.stopPropagation();
        removePendingFile(idx);
      });
      chip.appendChild(icon);
      chip.appendChild(nameSpan);
      chip.appendChild(removeBtn);
      bar.appendChild(chip);
    })(fi);
  }

  // Uploading indicator
  if (uploadingCount > 0) {
    var chip = document.createElement("div");
    chip.className = "file-chip file-chip-uploading";
    var spinner = document.createElement("span");
    spinner.className = "file-chip-spinner";
    var label = document.createElement("span");
    label.className = "file-chip-name";
    label.textContent = "Uploading" + (uploadingCount > 1 ? " (" + uploadingCount + ")" : "") + "...";
    chip.appendChild(spinner);
    chip.appendChild(label);
    bar.appendChild(chip);
  }

  // Pasted content chips
  for (var j = 0; j < pendingPastes.length; j++) {
    (function (idx) {
      var chip = document.createElement("div");
      chip.className = "pasted-chip";
      var preview = document.createElement("span");
      preview.className = "pasted-chip-preview";
      preview.textContent = pendingPastes[idx].preview;
      var label = document.createElement("span");
      label.className = "pasted-chip-label";
      label.textContent = "PASTED";
      var removeBtn = document.createElement("button");
      removeBtn.className = "pasted-chip-remove";
      removeBtn.innerHTML = iconHtml("x");
      removeBtn.addEventListener("click", function (e) {
        e.stopPropagation();
        removePendingPaste(idx);
      });
      chip.appendChild(preview);
      chip.appendChild(label);
      chip.appendChild(removeBtn);
      bar.appendChild(chip);
    })(j);
  }

  refreshIcons();
}

var MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB
var RESIZE_MAX_DIM = 1920;
var RESIZE_QUALITY = 0.85;
var MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB

// --- File upload ---
function uploadFile(file) {
  if (file.size > MAX_UPLOAD_BYTES) {
    if (ctx.addSystemMessage) ctx.addSystemMessage("File too large (max 50MB): " + file.name, true);
    return;
  }
  uploadingCount++;
  renderInputPreviews();
  // The server stores the file for the account that runs this session, so it
  // is only attached while the same session is still shown.
  var sessionId = currentSessionId();
  var basePath = ctx.basePath;
  var reader = new FileReader();
  reader.onload = function (ev) {
    var dataUrl = ev.target.result;
    var commaIdx = dataUrl.indexOf(",");
    var b64 = commaIdx !== -1 ? dataUrl.substring(commaIdx + 1) : "";

    var xhr = new XMLHttpRequest();
    xhr.open("POST", basePath + "api/upload");
    xhr.setRequestHeader("Content-Type", "application/json");
    xhr.onload = function () {
      uploadingCount--;
      var resp = null;
      try {
        resp = JSON.parse(xhr.responseText);
      } catch (e) {
        console.warn("[input] upload answer was not JSON:", e.message);
      }
      if (xhr.status !== 200 || !resp || !resp.path) {
        var reason = resp && resp.error ? " - " + resp.error : "";
        if (ctx.addSystemMessage) ctx.addSystemMessage("Upload failed: " + file.name + reason, true);
      } else if (currentSessionId() !== sessionId || ctx.basePath !== basePath) {
        if (ctx.addSystemMessage) ctx.addSystemMessage("Not attached: " + file.name + " was uploaded for another session. Attach it again here.", true);
      } else {
        pendingFiles.push({ name: resp.name || file.name, path: resp.path });
      }
      renderInputPreviews();
      if (ctx.processing && ctx.setSendBtnMode) {
        ctx.setSendBtnMode(hasSendableContent() ? "send" : "stop");
      }
    };
    xhr.onerror = function () {
      uploadingCount--;
      if (ctx.addSystemMessage) ctx.addSystemMessage("Upload failed: " + file.name, true);
      renderInputPreviews();
      if (ctx.processing && ctx.setSendBtnMode) {
        ctx.setSendBtnMode(hasSendableContent() ? "send" : "stop");
      }
    };
    xhr.send(JSON.stringify({ name: file.name, data: b64, sessionId: sessionId }));
  };
  reader.readAsDataURL(file);
}

function readImageBlob(blob) {
  var reader = new FileReader();
  reader.onload = function (ev) {
    var dataUrl = ev.target.result;
    // Check base64 payload size (~3/4 of base64 length)
    var commaIdx = dataUrl.indexOf(",");
    var b64 = commaIdx !== -1 ? dataUrl.substring(commaIdx + 1) : "";
    var estimatedBytes = b64.length * 0.75;

    if (estimatedBytes <= MAX_IMAGE_BYTES) {
      addPendingImage(dataUrl);
      return;
    }

    // Resize via canvas
    var img = new Image();
    img.onload = function () {
      var w = img.naturalWidth;
      var h = img.naturalHeight;
      var scale = Math.min(RESIZE_MAX_DIM / Math.max(w, h), 1);
      var nw = Math.round(w * scale);
      var nh = Math.round(h * scale);
      var canvas = document.createElement("canvas");
      canvas.width = nw;
      canvas.height = nh;
      var cx = canvas.getContext("2d");
      cx.drawImage(img, 0, 0, nw, nh);
      var resized = canvas.toDataURL("image/jpeg", RESIZE_QUALITY);
      addPendingImage(resized);
    };
    img.src = dataUrl;
  };
  reader.readAsDataURL(blob);
}

// --- Slash menu ---
function getAllCommands() {
  return paletteCommands(builtinCommands, ctx.slashCommands());
}

var _lastSlashRenderKey = "";

function showSlashMenu(filter) {
  slashFiltered = matchSlashCommands(getAllCommands(), filter);
  if (slashFiltered.length === 0) { hideSlashMenu(); return; }

  // Compute a cheap key to detect if the filtered set has changed
  var renderKey = slashFiltered.map(function (c) { return c.name; }).join(",");
  if (ctx.slashMenu.classList.contains("visible") && renderKey === _lastSlashRenderKey) {
    // Same candidates — just update highlight
    slashActiveIdx = 0;
    updateSlashHighlight();
    return;
  }
  _lastSlashRenderKey = renderKey;

  slashActiveIdx = 0;
  ctx.slashMenu.innerHTML = slashFiltered.map(function (c, i) {
    return '<div class="slash-item' + (i === 0 ? ' active' : '') + '" data-idx="' + i + '">' +
      slashItemHtml(c) + '</div>';
  }).join("");
  ctx.slashMenu.classList.add("visible");
  openInputList(ctx.slashMenu, ctx.inputEl, hideSlashMenu);
}

export function hideSlashMenu() {
  if (slashFiltered.length === 0 && slashActiveIdx === -1) return; // already hidden
  _lastSlashRenderKey = "";
  ctx.slashMenu.classList.remove("visible");
  ctx.slashMenu.innerHTML = "";
  slashActiveIdx = -1;
  slashFiltered = [];
  closeInputList(ctx.slashMenu);
}

function selectSlashItem(idx) {
  if (idx < 0 || idx >= slashFiltered.length) return;
  var cmd = slashFiltered[idx];
  ctx.inputEl.value = "/" + cmd.name + " ";
  hideSlashMenu();
  autoResize();
  ctx.inputEl.focus();
}

function updateSlashHighlight() {
  ctx.slashMenu.querySelectorAll(".slash-item").forEach(function (el, i) {
    el.classList.toggle("active", i === slashActiveIdx);
  });
  var activeEl = ctx.slashMenu.querySelector(".slash-item.active");
  if (activeEl) activeEl.scrollIntoView({ block: "nearest" });
}

// --- Input sync across devices ---
var inputSyncTimer = null;
function scheduleSendInputSync() {
  if (inputSyncTimer) clearTimeout(inputSyncTimer);
  inputSyncTimer = setTimeout(function () {
    inputSyncTimer = null;
    sendInputSync();
  }, 100);
}

function sendInputSync() {
  if (isRemoteInput) return;
  keepDraft();
  if (!ctx.ws || !ctx.connected) return;
  // In DM mode, send typing indicator instead of input_sync
  if (ctx.isDmMode && ctx.isDmMode()) {
    var hasText = ctx.inputEl.value.length > 0;
    var dk = ctx.getDmKey ? ctx.getDmKey() : null;
    if (dk) sendWsQuiet({ type: "dm_typing", dmKey: dk, typing: hasText });
    return;
  }
  sendWsQuiet({ type: "input_sync", text: ctx.inputEl.value });
}

export function handleInputSync(text) {
  // Somebody else's typing would otherwise be sent by this person's yes.
  if (holdsForTakeover()) return;
  isRemoteInput = true;
  ctx.inputEl.value = text;
  autoResize();
  isRemoteInput = false;
  receivedDraft(text);
  // Sync send/stop button state
  if (ctx.processing && ctx.setSendBtnMode) {
    ctx.setSendBtnMode(hasSendableContent() ? "send" : "stop");
  }
}

function createFileInput(accept, capture, multiple) {
  var input = document.createElement("input");
  input.type = "file";
  if (accept) input.accept = accept;
  if (capture) input.setAttribute("capture", capture);
  if (multiple) input.multiple = true;
  input.style.display = "none";
  document.body.appendChild(input);

  input.addEventListener("change", function () {
    if (input.files) {
      for (var i = 0; i < input.files.length; i++) {
        if (input.files[i].type.indexOf("image/") === 0) {
          readImageBlob(input.files[i]);
        } else {
          uploadFile(input.files[i]);
        }
      }
    }
    document.body.removeChild(input);
  });

  input.click();
}

// Replaces the composer's text (a queued command taken back for editing).
function writeComposer(text) {
  ctx.inputEl.value = text;
  resetAutoResize();
  autoResize();
  ctx.inputEl.focus();
  if (ctx.processing && ctx.setSendBtnMode) ctx.setSendBtnMode(hasSendableContent() ? "send" : "stop");
  keepDraft();
}

// --- Init ---
export function initInput(_ctx) {
  ctx = _ctx;

  // Initialise the @ agent menu with the input context.
  initAtAgents(ctx);

  registerDraftComposer({
    empty: function () { ctx.inputEl.value = ""; clearPendingImages(); },
    read: function () { return { text: ctx.inputEl.value, pastes: pendingPastes, attached: pendingImages.length + pendingFiles.length > 0 }; },
    write: function (text, pastes) {
      ctx.inputEl.value = text;
      if (pastes) { pendingPastes = pastes.slice(); renderInputPreviews(); }
      autoResize();
    },
  });

  // The ! command line draws into the composer and sends queued chat through it.
  registerComposer({
    read: function () { return ctx.inputEl.value; },
    write: writeComposer,
    restoreMessage: restoreMessage,
  });
  registerFrameSender(transmitFrame);
  registerTakeoverComposer({
    send: transmitFrame,
    keep: keepAttachments,
    restore: restoreComposer,
    unqueue: dropSentChat,
    note: function (text, isError) { ctx.addSystemMessage(text, isError); },
  });
  registerSocketProbe(function () { return ctx.ws; });
  registerDeliveredRenderer(function (m) { showSentMessage(m.text, m.images, m.pastes); });
  registerChatSender(function (entry) {
    if (entry.kind === "shell") return sendShellCommand(entry.command, transmitFrame);
    return dispatchChat(entry.text, entry.images, entry.pastes, entry.steerNow);
  });

  if (!slashMenuBound && ctx.slashMenu) {
    slashMenuBound = true;
    ctx.slashMenu.addEventListener("click", function (e) {
      var item = e.target.closest(".slash-item");
      if (!item) return;
      selectSlashItem(parseInt(item.dataset.idx, 10));
    });
  }

  // File (clip) button — opens file picker for all types
  var attachFileBtn = document.getElementById("attach-file-btn");
  if (attachFileBtn) {
    attachFileBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      createFileInput(null, null, true);
    });
  }

  // Image button — opens image picker (OS handles camera/gallery choice)
  var attachImageBtn = document.getElementById("attach-image-btn");
  if (attachImageBtn) {
    attachImageBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      createFileInput("image/*", null, true);
    });
  }

  // Mobile "+" button -> unified bottom sheet with attach/image + context sources
  var moreBtn = document.getElementById("input-more-btn");
  var moreSheet = document.getElementById("input-more-sheet");
  var moreHandle = null;
  function openMoreSheet() {
    if (!moreSheet) return;
    // Render context sources into mobile sheet containers
    try { renderContextPicker("-mobile"); } catch (e) {}
    // A shared sheet: Escape, the scrim and the close control close it. The exit
    // class plays the slide-down (css/input.css) before the node is hidden.
    moreHandle = showOverlay({ kind: "sheet", el: moreSheet, exit: { className: "closing", ms: INPUT_MORE_EXIT_MS } });
  }
  function closeMoreSheet() {
    if (moreHandle) moreHandle.close();
  }
  if (moreBtn && moreSheet) {
    moreBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      openMoreSheet();
    });

    var moreAttach = document.getElementById("input-more-attach");
    if (moreAttach) moreAttach.addEventListener("click", function () {
      closeMoreSheet();
      createFileInput(null, null, true);
    });
    var moreImage = document.getElementById("input-more-image");
    if (moreImage) moreImage.addEventListener("click", function () {
      closeMoreSheet();
      createFileInput("image/*", null, true);
    });
  }

  // Schedule button — opens the schedule panel (once or repeat, and the
  // session's armed scheduled inputs). Armed, it shows what the next typed
  // message is scheduled as; clicking it then clears that.
  var scheduleBtn = document.getElementById("schedule-btn");
  var scheduleLabelEl = null;

  // Paints the clock button for an armed schedule, or none.
  function showArmedSchedule(spec) {
    if (!scheduleBtn) return;
    if (scheduleLabelEl) { scheduleLabelEl.remove(); scheduleLabelEl = null; }
    if (!spec) {
      scheduleBtn.classList.remove("schedule-active", "schedule-expanded");
      scheduleBtn.title = "Schedule message";
      return;
    }
    scheduleBtn.classList.add("schedule-active", "schedule-expanded");
    scheduleBtn.title = "Scheduled: " + specTitle(spec, Date.now()) + " (click to clear)";
    scheduleLabelEl = document.createElement("span");
    scheduleLabelEl.className = "schedule-delay-label";
    scheduleLabelEl.textContent = specLabel(spec);
    scheduleBtn.appendChild(scheduleLabelEl);
  }
  _showArmedScheduleFn = showArmedSchedule;

  _schedulePanel = scheduleBtn ? createSchedulePanel({
    anchorEl: scheduleBtn,
    getInputs: function () { return getScheduledInputs(currentSessionId()); },
    canArm: function () { return canArmScheduledInput(currentSessionId()); },
    onArm: function (spec) { setArmedScheduleForSession(currentSessionId(), spec); },
    onSendNow: sendScheduledNow,
    onCancel: cancelScheduledInput,
  }) : null;

  if (scheduleBtn) {
    scheduleBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      if (getArmedSchedule(currentSessionId())) {
        _schedulePanel.close();
        setArmedScheduleForSession(currentSessionId(), null);
        return;
      }
      _schedulePanel.toggle();
    });
  }


  // Paste handler
  document.addEventListener("paste", function (e) {
    // Don't intercept paste when typing in modals or other non-chat inputs
    var target = e.target;
    if (target && target.closest && target.closest(".sticky-note, #notes-archive, #ralph-wizard, .confirm-modal, .scheduler-detail, .us-modal")) return;

    var cd = e.clipboardData;
    if (!cd) return;

    var found = false;

    // Try clipboardData.files first (better Safari/iOS support)
    if (cd.files && cd.files.length > 0) {
      for (var i = 0; i < cd.files.length; i++) {
        if (cd.files[i].type.indexOf("image/") === 0) {
          found = true;
          readImageBlob(cd.files[i]);
        } else if (cd.files[i].name) {
          found = true;
          uploadFile(cd.files[i]);
        }
      }
    }

    // Fall back to clipboardData.items
    if (!found && cd.items) {
      for (var i = 0; i < cd.items.length; i++) {
        if (cd.items[i].type.indexOf("image/") === 0) {
          var blob = cd.items[i].getAsFile();
          if (blob) {
            found = true;
            readImageBlob(blob);
          }
        } else if (cd.items[i].kind === "file") {
          var fileBlob = cd.items[i].getAsFile();
          if (fileBlob && fileBlob.name) {
            found = true;
            uploadFile(fileBlob);
          }
        }
      }
    }

    // File path paste: detect file:// URIs or Finder file references
    if (!found) {
      var filePaths = extractFilePaths(cd);
      if (filePaths.length > 0) {
        e.preventDefault();
        insertTextAtCursor(filePaths.join("\n"));
        found = true;
      }
    }

    // Long text paste → pasted chip
    if (!found) {
      var pastedText = cd.getData("text/plain");
      if (pastedText && pastedText.length >= 500) {
        e.preventDefault();
        pendingPastes.push(pasteEntry(pastedText));
        renderInputPreviews();
        keepDraft();
        found = true;
      }
    }

    if (found) e.preventDefault();
  });

  // Input event handlers
  ctx.inputEl.addEventListener("input", function () {
    if (ctx.disarmStickyBottom) ctx.disarmStickyBottom();
    scheduleAutoResize();
    scheduleSendInputSync();
    // Only hide ghost chips when one is actually visible — avoids a DOM query
    // + classList mutation (which triggers :has() recalc) on every keypress.
    if (ctx.hideSuggestionChips && ctx.getGhostSuggestion && ctx.getGhostSuggestion()) ctx.hideSuggestionChips();
    var val = ctx.inputEl.value;
    if (val.startsWith("/") && !val.includes(" ") && val.length > 1) {
      showSlashMenu(val.substring(1));
      hideMentionMenu();
      hideAgentMenu();
    } else if (val === "/") {
      showSlashMenu("");
      hideMentionMenu();
      hideAgentMenu();
    } else {
      hideSlashMenu();
      // Check for @mention / @agent — skip selectionStart read (forced layout)
      // when there is no @ in the value at all.
      if (val.indexOf("@") !== -1) {
        var mentionCheck = checkForMention(val, ctx.inputEl.selectionStart);
        if (mentionCheck.active) {
          setMentionAtIdx(mentionCheck.startIdx);
          // Agent menu takes priority: show it first. If it ends up empty (no
          // named agents match the query) fall through to the mention menu so
          // @user / plain:codex are still reachable. The two menus are mutually
          // exclusive — whichever is shown hides the other.
          showAgentMenu(mentionCheck.query);
          if (isAgentMenuActive()) {
            hideMentionMenu();
          } else {
            showMentionMenu(mentionCheck.query);
          }
        } else {
          hideAgentMenu();
          hideMentionMenu();
        }
      } else {
        hideAgentMenu();
        hideMentionMenu();
      }
    }
    // Toggle send/stop button based on input content during processing
    if (ctx.processing && ctx.setSendBtnMode) {
      ctx.setSendBtnMode(hasSendableContent() ? "send" : "stop");
    }
  });

  ctx.inputEl.addEventListener("compositionstart", function () { isComposing = true; });
  ctx.inputEl.addEventListener("compositionend", function () { isComposing = false; });

  ctx.inputEl.addEventListener("keydown", function (e) {
    // @ Agent menu keyboard navigation — takes priority over mention menu.
    if (isAgentMenuActive()) {
      if (agentMenuKeydown(e)) return;
    }
    // @Mention menu keyboard navigation (user-to-user / plain vendor)
    if (isMentionMenuVisible()) {
      if (mentionMenuKeydown(e)) return;
    }

    if (slashFiltered.length > 0 && ctx.slashMenu.classList.contains("visible")) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        slashActiveIdx = (slashActiveIdx + 1) % slashFiltered.length;
        updateSlashHighlight();
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        slashActiveIdx = (slashActiveIdx - 1 + slashFiltered.length) % slashFiltered.length;
        updateSlashHighlight();
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        selectSlashItem(slashActiveIdx);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        hideSlashMenu();
        return;
      }
    }

    // Backspace on empty input: remove mention chip if present
    if (e.key === "Backspace" && ctx.inputEl.value === "" && document.getElementById("input-mention-chip")) {
      e.preventDefault();
      removeMentionChip();
      return;
    }

    // Ctrl+J: insert newline (like Claude CLI)
    if (e.key === "j" && e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      var ta = ctx.inputEl;
      var start = ta.selectionStart;
      var end = ta.selectionEnd;
      var val = ta.value;
      ta.value = val.substring(0, start) + "\n" + val.substring(end);
      ta.selectionStart = ta.selectionEnd = start + 1;
      autoResize();
      return;
    }

    if (isSendNowKey(e, isMacPlatform()) && !isComposing) {
      e.preventDefault();
      sendNow();
      return;
    }

    // Up on an empty composer takes back ONE queued entry for editing, as native
    // does: the last queued ! command when nothing but ! commands is held on the
    // page, otherwise the last chat message still waiting to be delivered (it is
    // withdrawn at the agent first, then put in the composer). Anything else
    // leaves Up alone.
    if (e.key === "ArrowUp" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !isComposing &&
        ctx.inputEl.value === "" && !hasSendableContent()) {
      if (takeBackLastQueued(writeComposer)) {
        e.preventDefault();
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey && !isComposing) {
      // Mobile: Enter inserts newline, send via button only — except when
      // input is empty and a ghost suggestion is showing, in which case
      // Enter should adopt+send the suggestion (parity with desktop and
      // send-button behavior). hasSendableContent() guard ensures pasted
      // images/files still block ghost adoption. (lr-d46e)
      if ("ontouchstart" in window) {
        if (!hasSendableContent() && !ctx.processing) {
          var ghostMobile = ctx.getGhostSuggestion ? ctx.getGhostSuggestion() : "";
          if (ghostMobile) {
            e.preventDefault();
            ctx.inputEl.value = ghostMobile;
            if (ctx.hideSuggestionChips) ctx.hideSuggestionChips();
            sendMessage();
          }
        }
        return;
      }
      e.preventDefault();
      // While Claude is processing and the user has nothing queued, Enter
      // must not adopt a ghost suggestion — pressing Enter while waiting
      // should be a no-op, not a send of a stale suggestion the user never
      // typed. Predicate is the live state, not the button's CSS class —
      // the class can drift on mobile after backgrounding/reconnect and
      // wedge the input. (lr-e6b5 follow-up)
      if (ctx.processing && !hasSendableContent()) {
        return;
      }
      // If input has no sendable content but ghost suggestion is showing, adopt it.
      // Use hasSendableContent() instead of checking inputEl.value alone so that
      // pending images, pastes, or files block the ghost-text adoption — otherwise
      // pressing Enter with only a pasted image/block queued would send the
      // suggestion instead of the user's actual content.
      var ghost = ctx.getGhostSuggestion ? ctx.getGhostSuggestion() : "";
      if (!hasSendableContent() && ghost) {
        ctx.inputEl.value = ghost;
        if (ctx.hideSuggestionChips) ctx.hideSuggestionChips();
      }
      sendMessage();
    }
  });

  // Mobile: switch enterkeyhint to "enter" so keyboard shows return key
  if ("ontouchstart" in window) {
    ctx.inputEl.setAttribute("enterkeyhint", "enter");
  }

  // Touch has no Ctrl key: a long press of the send button, with a message ready
  // during a turn, is send-now. Registered first so it can swallow its own click.
  initSendLongPress(ctx.sendBtn, function () { return !!ctx.processing && hasSendableContent(); }, sendNow);

  // Send/Stop button — gate on live state, not the button's CSS class.
  // If Claude is processing and the user has nothing queued, the click
  // is a Stop, never a send (no ghost-suggestion adoption from a Stop
  // click). Otherwise it's a send. The CSS class is just a visual cue
  // and can drift on mobile after backgrounding/reconnect; predicating
  // user-facing behavior on it wedges the input on mobile. (lr-e6b5 follow-up)
  ctx.sendBtn.addEventListener("click", function () {
    if ((ctx.processing || isShellPending()) && !hasSendableContent()) {
      if (isWaiting()) return showToast("Waiting for the console. Nothing was stopped, and the turn runs on.", "warn");
      if (ctx.connected) {
        ctx.ws.send(JSON.stringify({ type: "stop" }));
      }
      return;
    }
    // Adopt ghost suggestion if input is empty
    var ghost = ctx.getGhostSuggestion ? ctx.getGhostSuggestion() : "";
    if (!hasSendableContent() && ghost) {
      ctx.inputEl.value = ghost;
      if (ctx.hideSuggestionChips) ctx.hideSuggestionChips();
      sendMessage();
      return;
    }
    if (hasSendableContent()) {
      sendMessage();
      return;
    }
  });
  ctx.sendBtn.addEventListener("dblclick", function (e) { e.preventDefault(); });
}
