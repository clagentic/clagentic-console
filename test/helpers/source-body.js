"use strict";
// Test helper, not a test file: the text of one function in a source file, found
// structurally (from its declaration to its matching closing brace), so a check
// on what a function contains does not depend on how long the function is.

/**
 * @param {string} source
 * @param {string} marker text that starts the declaration, e.g. "function clearAll".
 * @returns {string} from the marker to the closing brace of the function's body.
 */
function bodyOf(source, marker) {
  var start = source.indexOf(marker);
  if (start === -1) throw new Error("not found in source: " + marker);
  // A function has a parameter list before its body; a CSS rule does not.
  var firstBrace = source.indexOf("{", start);
  var firstParen = source.indexOf("(", start);
  var open = firstParen !== -1 && firstParen < firstBrace ? source.indexOf("{", source.indexOf(")", firstParen)) : firstBrace;
  var depth = 0;
  for (var i = open; i < source.length; i++) {
    var ch = source[i];
    if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error("unbalanced braces after: " + marker);
}

module.exports = { bodyOf: bodyOf };
