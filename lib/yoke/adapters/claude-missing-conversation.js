// claude-missing-conversation.js - Claude's answer that it does not have the
// conversation it was asked to resume, recognised here and nowhere else. It is
// handed on as `conversationMissing`, the id Claude named, on the result frame
// and on a thrown error.

// A resume says the first, a fork of the same id the second.
var WORDS = [/No conversation found with session ID: ([\w-]+)/, /\bSession ([\w-]+) not found\b/];

function namedIn(text) {
  for (var i = 0; i < WORDS.length; i++) {
    var found = WORDS[i].exec(String(text || ""));
    if (found) return found[1];
  }
  return null;
}

/** The id an SDK result names as missing, or null. */
function fromResult(raw) {
  if (raw.subtype !== "error_during_execution" || !Array.isArray(raw.errors)) return null;
  return namedIn(raw.errors.join("\n"));
}

/** Names the missing id on a thrown error, when its words or its stderr do. */
function mark(err) {
  var id = err && (namedIn(err.message) || namedIn(err.stderr));
  if (id) err.conversationMissing = id;
  return err;
}

module.exports = { fromResult: fromResult, mark: mark };
