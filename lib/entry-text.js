// A message's text is a string, and its pasted texts are strings.
var TYPES = /^(user_message|user_mention|mention_user|mention_response|delta)$/;
function isString(value) { return typeof value === "string"; }
function isPlainText(m) {
  return (m.text == null || isString(m.text)) && (m.pastes == null || (Array.isArray(m.pastes) && m.pastes.every(isString)));
}

// A stored entry as it can be read: a copy when something in it is not text.
function readableEntry(entry) {
  if (!entry || !TYPES.test(entry.type) || isPlainText(entry)) return entry;
  var pastes = Array.isArray(entry.pastes) ? entry.pastes.filter(isString) : undefined;
  return Object.assign({}, entry, { text: isString(entry.text) ? entry.text : "", pastes: pastes });
}

module.exports = { isPlainText: isPlainText, readableEntry: readableEntry };
