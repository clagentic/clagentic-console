// Values written into the HTML the server makes.

// For element text and quoted attribute values.
function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// A value as a JavaScript literal inside a script element, with the less-than
// sign written as an escape.
function scriptJson(value) {
  return JSON.stringify(value).replace(/</g, "\\u003c");
}

module.exports = { escapeHtml: escapeHtml, scriptJson: scriptJson };
