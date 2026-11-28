// new-session-settings-file.js - the optional settings-file path for a new
// session. One field in the sidebar's New Session actions, read by every
// new_session sender (New Session, the preferred-agent quick start, the agent
// picker). Empty by default, never stored: the value lives only in the field,
// and a send clears it.

var currentValue = "";
var fieldEl = null;

// The new_session message fields for the value: the key is absent when the
// field is empty or only whitespace, so the message is unchanged then.
export function settingsFileFields() {
  var path = currentValue.trim();
  return path ? { settingsFile: path } : {};
}

// Call after a new_session carrying the fields was sent.
export function clearSettingsFile() {
  currentValue = "";
  if (fieldEl) fieldEl.value = "";
}

export function createSettingsFileField() {
  var wrap = document.createElement("div");
  wrap.className = "session-settings-file";
  var input = document.createElement("input");
  input.type = "text";
  input.className = "session-settings-file-input";
  input.placeholder = "Settings file path (optional)";
  input.title = "Absolute path of a settings file the new session loads in addition to its other settings. It can set the permission mode, permission rules and hooks for that session.";
  input.setAttribute("aria-label", "Settings file path for the next new session (optional)");
  input.autocomplete = "off";
  input.spellcheck = false;
  input.value = currentValue;
  input.addEventListener("input", function () { currentValue = input.value; });
  fieldEl = input;
  wrap.appendChild(input);
  return wrap;
}
