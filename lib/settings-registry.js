"use strict";

// The server-wide settings the `clagentic-console settings` verb can read and
// change, keyed by name. Each entry is { read, pick, apply, default }:
//   read(config)         the value now in effect
//   pick(value)          { ok: true, value } or { ok: false, reason }; the same
//                        validator the Settings page uses, never a second copy
//   apply(config, value) updates the daemon configuration object in place
//   default              the value used when nothing is stored
// A new key is a new entry here; the IPC and CLI layers do not change.
//
// An entry that also carries
//   announce(config)     the message sent to connected pages after a change
// is served by the daemon's one generic hook pair (onGetSetting / onSetSetting)
// over the WebSocket, the raw IPC verbs and the settings verb alike. Such an
// entry only validates, stores and announces; a setting with any other side
// effect keeps its own hooks. A refusal is the validator's own reason, never a
// clamped value.

var promptExpiry = require("./prompt-expiry");
var promptExpirySettings = require("./prompt-expiry-settings");
var chatWidth = require("./chat-width");
var sessionListAvatars = require("./session-list-avatars");
var memoryLimits = require("./memory-limits");
var memorySettingValidate = require("./memory-setting-validate");
var permissionSettings = require("./permission-settings");
var promptReminders = require("./prompt-reminders");
var outboundLedger = require("./outbound-ledger");

var SETTINGS = {};

// A numeric key kept in daemon.json as it was saved; unset means the default.
function storedNumberEntry(key, fallback, validate, announceType) {
  return {
    default: fallback,
    read: function (config) {
      return config[key] !== undefined ? config[key] : fallback;
    },
    pick: function (value) {
      var result = validate(value);
      return result.ok ? { ok: true, value: result.value } : { ok: false, reason: result.error };
    },
    apply: function (config, value) {
      config[key] = value;
    },
    announce: function (config) {
      var message = { type: announceType };
      message[key] = config[key] !== undefined ? config[key] : fallback;
      return message;
    },
  };
}

SETTINGS[promptExpiry.KEY] = {
  default: promptExpiry.DEFAULT_MINUTES,
  read: function (config) {
    return promptExpiry.readExpiryMinutes(config);
  },
  pick: function (value) {
    var request = { type: "set_prompt_expiry_settings" };
    request[promptExpiry.KEY] = value;
    var picked = promptExpirySettings.pickSettingChange(request);
    return picked.ok ? { ok: true, value: picked.minutes } : { ok: false, reason: picked.reason };
  },
  apply: function (config, value) {
    return promptExpirySettings.applySettingChange(config, value);
  },
};

// The width of the conversation column for a person who has not chosen one in
// Appearance. Each person's own choice (a per-user setting) always wins; this is
// only what the profile reports when they have none.
SETTINGS.chatWidth = {
  default: chatWidth.DEFAULT_CHAT_WIDTH,
  read: function (config) {
    return chatWidth.isChatWidth(config.chatWidth) ? config.chatWidth : chatWidth.DEFAULT_CHAT_WIDTH;
  },
  pick: function (value) {
    if (chatWidth.isChatWidth(value)) return { ok: true, value: value };
    return { ok: false, reason: "chatWidth must be one of: " + chatWidth.CHAT_WIDTHS.join(", ") + "." };
  },
  apply: function (config, value) {
    if (value === chatWidth.DEFAULT_CHAT_WIDTH) delete config.chatWidth;
    else config.chatWidth = value;
  },
};

// Whether a session run by a named agent shows that agent's avatar in the session
// lists, for a person who has not chosen in Appearance. Their own choice (a
// per-user setting) always wins; this is only what the profile reports when they
// have none.
SETTINGS.sessionListAvatars = {
  default: sessionListAvatars.DEFAULT_SESSION_LIST_AVATARS,
  read: function (config) {
    return sessionListAvatars.isSessionListAvatars(config.sessionListAvatars)
      ? config.sessionListAvatars
      : sessionListAvatars.DEFAULT_SESSION_LIST_AVATARS;
  },
  pick: function (value) {
    if (sessionListAvatars.isSessionListAvatars(value)) return { ok: true, value: value };
    return { ok: false, reason: "sessionListAvatars must be true or false." };
  },
  apply: function (config, value) {
    if (value === sessionListAvatars.DEFAULT_SESSION_LIST_AVATARS) delete config.sessionListAvatars;
    else config.sessionListAvatars = value;
  },
};

// The memory guard reads both keys from daemon.json before each query.
SETTINGS.memAvailableMinMB = storedNumberEntry(
  "memAvailableMinMB",
  memoryLimits.DEFAULT_MEM_AVAILABLE_MIN_MB,
  memorySettingValidate.validateMemAvailableThresholdMB,
  "mem_available_threshold_changed"
);

SETTINGS.tokensPerMbHeadroom = storedNumberEntry(
  "tokensPerMbHeadroom",
  memoryLimits.DEFAULT_TOKENS_PER_MB_HEADROOM,
  memorySettingValidate.validateTokensPerMbHeadroom,
  "tokens_per_mb_headroom_changed"
);

// Whether a project added to the server is enrolled in Clagentic: Lite when it
// is installed. A non-boolean is refused, not coerced.
SETTINGS.liteAutoEnroll = {
  default: false,
  read: function (config) {
    return !!config.liteAutoEnroll;
  },
  pick: function (value) {
    if (typeof value === "boolean") return { ok: true, value: value };
    return { ok: false, reason: "liteAutoEnroll must be true or false." };
  },
  apply: function (config, value) {
    config.liteAutoEnroll = value;
  },
  announce: function (config) {
    return { type: "daemon_config_changed", liteAutoEnroll: !!config.liteAutoEnroll };
  },
};

// The origin a session-open or send-input turn is reported to come from. Stored
// the way the Settings page stores it: the key is absent at the default.
SETTINGS.triggerTurnOrigin = {
  default: permissionSettings.DEFAULT_TRIGGER_TURN_ORIGIN,
  read: function (config) {
    return permissionSettings.readPermissionSettings(config).triggerTurnOrigin;
  },
  pick: function (value) {
    if (permissionSettings.TRIGGER_TURN_ORIGINS.indexOf(value) !== -1) return { ok: true, value: value };
    return {
      ok: false,
      reason: "triggerTurnOrigin must be one of: " + permissionSettings.TRIGGER_TURN_ORIGINS.join(", ") + ".",
    };
  },
  apply: function (config, value) {
    if (value === permissionSettings.DEFAULT_TRIGGER_TURN_ORIGIN) delete config.triggerTurnOrigin;
    else config.triggerTurnOrigin = value;
  },
  announce: function (config) {
    return permissionSettings.settingsMessage(permissionSettings.readPermissionSettings(config));
  },
};

// The prompt reminder schedule as one value { enabled, scheduleMinutes,
// repeatMinutes }. The sweep reads daemon.json each time, so a change applies at
// the next sweep. Stored the way the sweep reads it: the key is absent at the
// default.
SETTINGS.promptReminders = {
  default: promptReminders.DEFAULT_SETTINGS,
  read: function (config) {
    return promptReminders.resolveSettings(config.promptReminders);
  },
  pick: promptReminders.pickSettingChange,
  apply: function (config, value) {
    if (promptReminders.isDefaultSettings(value)) delete config.promptReminders;
    else config.promptReminders = value;
  },
  announce: function (config) {
    return { type: "prompt_reminders_changed", promptReminders: SETTINGS.promptReminders.read(config) };
  },
};

// How many days the outbound ledger keeps what a session sent; 0 turns it off.
// Read at each ledger write and prune, so a change needs no restart.
SETTINGS.outboundRetentionDays = {
  default: outboundLedger.DEFAULT_RETENTION_DAYS,
  read: function (config) {
    return outboundLedger.retentionDaysFrom(config.outboundRetentionDays).days;
  },
  pick: outboundLedger.pickRetentionDays,
  apply: function (config, value) {
    if (value === outboundLedger.DEFAULT_RETENTION_DAYS) delete config.outboundRetentionDays;
    else config.outboundRetentionDays = value;
  },
  announce: function (config) {
    return { type: "outbound_retention_changed", outboundRetentionDays: SETTINGS.outboundRetentionDays.read(config) };
  },
};

/** The entry for a key, or null. Own keys only, so "constructor" is not a setting. */
function findSetting(key) {
  return Object.prototype.hasOwnProperty.call(SETTINGS, key) ? SETTINGS[key] : null;
}

/**
 * Validates and applies a change to a key served by the generic hook pair, in
 * place on `config`; the caller saves. { ok: true, value } with the value now in
 * effect, or { ok: false, error, value } with the validator's own reason and
 * the unchanged value; nothing is applied on a refusal.
 */
function changeKeyedSetting(config, key, value) {
  var entry = findSetting(key);
  if (!entry || typeof entry.announce !== "function") return { ok: false, error: "Unknown setting: " + String(key) };
  var picked = entry.pick(value);
  if (!picked.ok) return { ok: false, error: picked.reason, value: entry.read(config) };
  entry.apply(config, picked.value);
  return { ok: true, value: entry.read(config) };
}

function settingKeys() {
  return Object.keys(SETTINGS);
}

module.exports = {
  findSetting: findSetting,
  changeKeyedSetting: changeKeyedSetting,
  settingKeys: settingKeys,
};
