"use strict";

// What the feed holds of a prompt's tool input. A prompt item carries tool input,
// which can be a whole file; only a short preview of each value is kept, so the
// feed's memory and its snapshot stay bounded however large the input is.

var TOOL_INPUT_BUDGET_CHARS = 2000;
var TOOL_INPUT_VALUE_CHARS = 500;

function clip(text) {
  return text.length > TOOL_INPUT_VALUE_CHARS ? text.slice(0, TOOL_INPUT_VALUE_CHARS) + "... (truncated)" : text;
}

// One top-level value, cut. A string is clipped; an oversized nested object or
// array becomes a small marker object, so a field the card reads as an object
// stays an object. Anything else is kept.
function shrinkValue(v) {
  if (typeof v === "string") return clip(v);
  if (v !== null && typeof v === "object") {
    var text = JSON.stringify(v);
    if (text.length <= TOOL_INPUT_VALUE_CHARS) return v;
    return { _truncated: true, preview: clip(text) };
  }
  return v;
}

/**
 * An object input keeps its top-level keys (the card reads fields from it), each
 * large value cut by shrinkValue, and is held to the total budget by keeping
 * leading keys until the next would overflow; a cut input carries _truncated.
 * Each entry is serialized once. An input within the budget is returned as it
 * is; a non-object input over it becomes a clipped string.
 * @param {*} input
 */
function truncateToolInput(input) {
  if (input === null || input === undefined) return input;
  var serialized;
  try { serialized = JSON.stringify(input); } catch (e) { return "(tool input not serializable)"; }
  if (serialized === undefined || serialized.length <= TOOL_INPUT_BUDGET_CHARS) return input;
  if (typeof input !== "object" || Array.isArray(input)) return clip(serialized);
  var out = { _truncated: true };
  var size = JSON.stringify(out).length;
  var keys = Object.keys(input);
  for (var i = 0; i < keys.length; i++) {
    var value = shrinkValue(input[keys[i]]);
    var valueText = JSON.stringify(value);
    if (valueText === undefined) continue;
    // "key":value plus the comma that joins it to the entries before it.
    var entrySize = JSON.stringify(keys[i]).length + 1 + valueText.length + 1;
    if (size + entrySize > TOOL_INPUT_BUDGET_CHARS) break;
    out[keys[i]] = value;
    size += entrySize;
  }
  return out;
}

module.exports = { truncateToolInput: truncateToolInput, TOOL_INPUT_BUDGET_CHARS: TOOL_INPUT_BUDGET_CHARS, TOOL_INPUT_VALUE_CHARS: TOOL_INPUT_VALUE_CHARS };
