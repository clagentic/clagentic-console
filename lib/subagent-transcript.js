"use strict";

// A subagent's transcript as the read-only view draws it. The SDK returns raw
// session messages (provider content blocks); the client is sent a small,
// bounded shape instead: who spoke, and per block either text, a tool call
// with a one-line summary of its input, or a tool result.

var TEXT_MAX = 8000;
var INPUT_SUMMARY_MAX = 300;
var PAGE_DEFAULT = 200;
var PAGE_MAX = 500;

function clip(text, max) {
  if (typeof text !== "string") return "";
  return text.length > max ? text.slice(0, max - 3) + "..." : text;
}

function resultText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(function (c) { return c && c.type === "text" && typeof c.text === "string"; })
    .map(function (c) { return c.text; })
    .join("\n");
}

function inputSummary(input) {
  try { return clip(JSON.stringify(input === undefined ? {} : input), INPUT_SUMMARY_MAX); } catch (e) { return ""; }
}

function shapeBlock(block) {
  if (typeof block === "string") return { kind: "text", text: clip(block, TEXT_MAX) };
  if (!block || typeof block !== "object") return null;
  if (block.type === "text") return { kind: "text", text: clip(block.text, TEXT_MAX) };
  if (block.type === "tool_use") return { kind: "tool_use", name: clip(block.name, 80), summary: inputSummary(block.input) };
  if (block.type === "tool_result") return { kind: "tool_result", text: clip(resultText(block.content), TEXT_MAX), isError: block.is_error === true };
  return null;
}

/**
 * @param {object} m an SDK session message
 * @returns {{uuid: ?string, role: string, parentAgentId: ?string, blocks: object[]}}
 */
function shapeMessage(m) {
  var body = m && m.message && typeof m.message === "object" ? m.message.content : null;
  var blocks = (Array.isArray(body) ? body : body == null ? [] : [body]).map(shapeBlock).filter(Boolean);
  return {
    uuid: typeof m.uuid === "string" ? m.uuid : null,
    role: m.type === "assistant" ? "assistant" : "user",
    parentAgentId: typeof m.parent_agent_id === "string" ? m.parent_agent_id : null,
    blocks: blocks,
  };
}

/** The page the client asked for, clamped: {limit, offset}. */
function pageFrom(msg) {
  var limit = Number.isInteger(msg && msg.limit) && msg.limit > 0 ? Math.min(msg.limit, PAGE_MAX) : PAGE_DEFAULT;
  var offset = Number.isInteger(msg && msg.offset) && msg.offset > 0 ? msg.offset : 0;
  return { limit: limit, offset: offset };
}

module.exports = { shapeMessage: shapeMessage, pageFrom: pageFrom };
