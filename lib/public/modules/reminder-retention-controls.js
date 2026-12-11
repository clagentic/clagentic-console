// reminder-retention-controls.js - the prompt reminder schedule and the outbound
// ledger retention on the server settings page. The server holds both values
// (lib/settings-registry.js), sends them with the daemon configuration and after
// every change, and checks every value itself: this module sends what was typed
// and shows the server's reason when it refuses, so the page and
// `clagentic-console settings set` give the same answer. The cards are shown to
// administrators only, and only an administrator's change is accepted. The
// message handlers are registered by app-messages.js.

// What the server runs with until it says otherwise; the hints on the page name
// the same values.
var DEFAULT_REMINDERS = { enabled: true, scheduleMinutes: [5, 15, 30], repeatMinutes: 60 };
var DEFAULT_RETENTION_DAYS = 30;

var currentReminders = DEFAULT_REMINDERS;
var currentRetention = DEFAULT_RETENTION_DAYS;
var sendSetting = null;

function byId(id) {
  return document.getElementById(id);
}

function showProblem(id, text) {
  var el = byId(id);
  if (el) el.textContent = text || "";
}

function scheduleText(minutes) {
  return minutes.join(", ");
}

// A blank field is sent as it is, not as 0, so the server refuses it with its reason.
function numberOrRaw(text) {
  var typed = text.trim();
  return typed === "" ? typed : Number(typed);
}

function remindersFromControls() {
  var scheduleEl = byId("ss-reminders-schedule");
  var tokens = scheduleEl.value.split(/[\s,]+/).filter(function (t) { return t !== ""; });
  return {
    enabled: byId("ss-reminders-enabled").checked,
    scheduleMinutes: tokens.map(Number),
    repeatMinutes: numberOrRaw(byId("ss-reminders-repeat").value),
  };
}

function paintReminders() {
  var enabledEl = byId("ss-reminders-enabled");
  var scheduleEl = byId("ss-reminders-schedule");
  var repeatEl = byId("ss-reminders-repeat");
  if (!enabledEl || !scheduleEl || !repeatEl) return;
  enabledEl.checked = currentReminders.enabled;
  scheduleEl.value = scheduleText(currentReminders.scheduleMinutes);
  repeatEl.value = String(currentReminders.repeatMinutes);
}

function paintRetention() {
  var input = byId("ss-outbound-retention");
  if (input) input.value = String(currentRetention);
}

function isReminders(v) {
  return !!v && typeof v === "object" && typeof v.enabled === "boolean" &&
    Array.isArray(v.scheduleMinutes) && typeof v.repeatMinutes === "number";
}

function takeReminders(v) {
  if (isReminders(v)) currentReminders = v;
}

function takeRetention(v) {
  if (typeof v === "number" && isFinite(v)) currentRetention = v;
}

/**
 * Binds the controls and draws the latest values. sendMsg(type, data) is the
 * page's WebSocket sender; it is kept for the controls to use.
 */
export function renderReminderRetentionSettings(sendMsg) {
  if (sendMsg) sendSetting = sendMsg;
  paintReminders();
  paintRetention();
  ["ss-reminders-enabled", "ss-reminders-schedule", "ss-reminders-repeat"].forEach(function (id) {
    var el = byId(id);
    if (!el) return;
    el.onchange = function () {
      showProblem("ss-reminders-problem", "");
      if (sendSetting) sendSetting("set_prompt_reminders", { value: remindersFromControls() });
    };
  });
  var retentionEl = byId("ss-outbound-retention");
  if (retentionEl) {
    retentionEl.onchange = function () {
      showProblem("ss-outbound-retention-problem", "");
      if (sendSetting) sendSetting("set_outbound_retention_days", { value: numberOrRaw(retentionEl.value) });
    };
  }
}

/** The values the server reports with its configuration when the page opens. */
export function applyReminderRetentionConfig(config) {
  takeReminders(config.promptReminders);
  takeRetention(config.outboundRetentionDays);
  paintReminders();
  paintRetention();
}

// A refused set carries the value still in effect, so the controls go back to it.
export function handlePromptRemindersResult(msg) {
  takeReminders(msg.promptReminders);
  paintReminders();
  showProblem("ss-reminders-problem", msg.ok ? "" : msg.error || "The schedule was not saved.");
}

export function handlePromptRemindersChanged(msg) {
  takeReminders(msg.promptReminders);
  paintReminders();
  showProblem("ss-reminders-problem", "");
}

export function handleOutboundRetentionResult(msg) {
  takeRetention(msg.outboundRetentionDays);
  paintRetention();
  showProblem("ss-outbound-retention-problem", msg.ok ? "" : msg.error || "The retention was not saved.");
}

export function handleOutboundRetentionChanged(msg) {
  takeRetention(msg.outboundRetentionDays);
  paintRetention();
  showProblem("ss-outbound-retention-problem", "");
}
