// session-title.js - the pieces of a session's title that do not depend on the
// vendor CLI: the first-line title, the placeholder an externally opened
// session starts with, and the title an opened or restored session shows.
//
// Order of what a session shows (see docs/guides/architecture.md, "Session
// titles"): the operator's rename, the name given at open, the CLI's ai-title
// (lib/session-ai-title.js), the first line of the opening prompt, then the
// placeholder. This module owns the last three and the name.

var PLACEHOLDER = "External trigger";
var FIRST_LINE_MAX = 50;

// Code-point-aware truncation: String#slice cuts by UTF-16 unit and can split a
// surrogate pair (most emoji, many CJK characters) into a broken glyph.
function truncateCodePointSafe(str, maxLen) {
  var codePoints = Array.from(str);
  if (codePoints.length <= maxLen) return str;
  return codePoints.slice(0, maxLen).join("");
}

// The first-message title, before the CLI has written its own: real message
// text, else the first paste (a long paste is diverted into msg.pastes with
// msg.text empty), else "Image". Whitespace is collapsed before truncating
// because pastes are commonly multi-line. msg is raw client JSON, so a
// non-string entry falls through to "Image" instead of reaching .replace().
function deriveProvisionalTitle(msg) {
  var source = msg && msg.text;
  if (!source && msg && msg.pastes && msg.pastes.length > 0) {
    source = msg.pastes[0];
  }
  var collapsed = typeof source === "string"
    ? truncateCodePointSafe(source.replace(/\s+/g, " ").trim(), FIRST_LINE_MAX)
    : "";
  return collapsed || "Image";
}

// The first-line title of a prompt, or "" when it has no text.
function firstLineTitle(prompt) {
  if (typeof prompt !== "string" || !prompt.trim()) return "";
  return deriveProvisionalTitle({ text: prompt });
}

// A title that is the placeholder, with or without the trigger-id suffix.
function isPlaceholderTitle(title) {
  return typeof title === "string" && (title === PLACEHOLDER || title.indexOf(PLACEHOLDER + " — ") === 0);
}

// The title an externally opened session starts with, and whether it is only
// provisional (a first line the CLI's title may replace).
// req: { sessionName?, contextNote?, triggerId?, prompt }
function openedTitle(req) {
  if (req.sessionName) return { title: req.sessionName, provisional: false };
  if (req.contextNote) return { title: req.contextNote + triggerSuffix(req.triggerId), provisional: false };
  var first = firstLineTitle(req.prompt);
  if (first) return { title: first, provisional: true };
  return { title: PLACEHOLDER + triggerSuffix(req.triggerId), provisional: false };
}

function triggerSuffix(triggerId) {
  return triggerId ? " — " + String(triggerId).substring(0, 12) : "";
}

// A session saved with the placeholder takes its name, else the first line of
// its first recorded prompt. Anything else is left as saved. Returns the
// title to show, or null to change nothing.
function restoredTitle(saved, firstPrompt) {
  if (!isPlaceholderTitle(saved.title) || saved.titleManuallySet) return null;
  if (saved.sessionName) return saved.sessionName;
  return firstLineTitle(firstPrompt) || null;
}

// True when the title is the one the session's own name gave it, so an
// ai-title must not replace it.
function titleIsName(session) {
  return !!session.sessionName && session.title === session.sessionName;
}

module.exports = {
  PLACEHOLDER: PLACEHOLDER,
  deriveProvisionalTitle: deriveProvisionalTitle,
  firstLineTitle: firstLineTitle,
  isPlaceholderTitle: isPlaceholderTitle,
  openedTitle: openedTitle,
  restoredTitle: restoredTitle,
  titleIsName: titleIsName,
};
