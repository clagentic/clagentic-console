"use strict";

// session-export.js - a session's conversation as one Markdown file.
//
// GET <project>/api/session-export?session=<number>&conversation=<lasting id>
//
// The number is handed out anew after a restart, so the request names the
// lasting id too and both must fit. Whoever may open the session may export it,
// judged when the request comes. The console's own session record is read
// forwards in chunks, up to the size it had then, so other work runs in between.
//
// An export is not the record: only the kinds in KINDS are written, and a kind
// this module does not know is left out. Everything anybody wrote stands either
// behind "> " or as one cleaned, escaped line after words of the export's own,
// so it cannot pass as another message or another name.

var fs = require("fs");
var { forClient, isOperatorEntry } = require("./injected-sender");
var { readableEntry } = require("./entry-text");
var { oneLine } = require("./prompt-label");
var { sessionPathWithin } = require("./session-id");
var { logField } = require("./log-field");
var vendors = require("./yoke/registry");

var ROUTE = "/api/session-export";
var REFUSAL = "This session is not available.";
var CHUNK_BYTES = 64 * 1024;
// The recorded kinds that are read. "delta" is the agent's text; the four
// mention kinds are messages too.
var KINDS = ["user_message", "delta", "tool_start", "user_mention", "mention_user", "mention_response", "context_preview"];
// These end the agent's message and write nothing themselves.
var TURN_ENDS = ["thinking_start", "result", "done"];
var PREFACE = "This file is not the whole record of the session. Left out: what tools were given and what they returned, " +
  "the agent's thinking, plans put up for approval, the work of subagents, permission questions and their answers, pictures (their number is named), commands typed " +
  "with ! and their output, details of identity and acting agent, and the console's own notices and diagnostics. " +
  "The messages are as written, including anything secret in them. Every line of a message begins with \">\".";

var NOTHING = "There are no messages in this conversation.\n";
var UNSAVED = "This session has no stored record yet, so its messages could not be exported.\n";
var LOST = "One entry of the record could not be read and is missing here.\n\n";
var PROGRAM = "An entry the agent's program wrote, such as a command and its output, is left out here.\n\n";
// In an imported record, a text that opens a tag with "-" or "_" in its name was
// written by a program. "command-" tags hold a slash command somebody typed.
var PROGRAM_TAG = /^<(?!command-)[a-z]+[-_][a-z_-]*>/;

function readAt(fd, chunk, position) {
  return new Promise(function (resolve, reject) {
    fs.read(fd, chunk, 0, chunk.length, position, function (e, got) { if (e) reject(e); else resolve(got); });
  });
}

// One bounded line of somebody's text, unable to act as Markdown.
function escapeLine(raw) {
  return oneLine(raw).replace(/[\\`*_[\]<>#~&|]/g, "\\$&");
}

// Raw HTML reaches beyond its quotation (an unclosed comment hides what follows),
// a link definition, quoted or listed too, serves the whole file, and a picture
// loads on opening. Such a message stands in a code fence longer than any in it.
// Plain searches, so that no text takes long.
function quote(text) {
  if (/<[A-Za-z!?/]/.test(text) || text.indexOf("]:") !== -1 || text.indexOf("![") !== -1) {
    var runs = text.match(/`+/g) || [];
    var length = runs.reduce(function (most, run) { return Math.max(most, run.length + 1); }, 3);
    var fence = "`".repeat(length);
    text = fence + "\n" + text + "\n" + fence;
  }
  // One pass: a list of a long message's lines holds everybody else up.
  return "> " + text.replace(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/g, "\n> ");
}

function when(ts) {
  var date = new Date(typeof ts === "number" ? ts : NaN);
  return isNaN(date.getTime()) ? "time not recorded" : date.toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

// The name and what the page says beside it, for a user_message.
function sender(entry) {
  if (isOperatorEntry(entry)) return { name: entry.fromName || "Person (name not recorded)", notes: [] };
  var shown = forClient(entry);
  var kind = shown.senderKind;
  // The two fallbacks are the page's words (public/modules/injected-label.js).
  var name = shown.fromName || (kind === "undeclared" ? "Undeclared sender" : "injected (sender not recorded)");
  var notes = ["not typed here", shown.initiator, shown.contextNote];
  if (kind === "declared" || kind === "undeclared" || kind === "extracted") notes.push(kind);
  if (kind === "extracted" && shown.declaredName) notes.push("declared as " + shown.declaredName);
  return { name: name, notes: notes.filter(Boolean) };
}

function block(name, notes, ts, text, pictures) {
  var head = ["**" + escapeLine(name) + "**"].concat(notes.map(escapeLine), when(ts));
  var out = "### " + head.join(" · ") + "\n\n";
  if (text) out += quote(text) + "\n\n";
  if (pictures > 0) out += "Pictures left out: " + pictures + "\n\n";
  return out;
}

// Turns recorded entries, in order, into the file's text. push() and end()
// answer what is ready to be written. `givenBack` holds the ids of messages the
// agent never took.
function createWriter(agentName, givenBack) {
  var agentText = [];
  var agentTs = null;
  // What was written last; null while nothing was.
  var last = null;

  function agentBlock() {
    var text = agentText.join("");
    agentText = [];
    return text.trim() ? block(agentName, ["agent"], agentTs, text, 0) : "";
  }

  function own(entry) {
    var images = entry.imageRefs || entry.images;
    var pictures = entry.imageCount || (images ? images.length : 0);
    switch (entry.type) {
      case "user_message": {
        if (entry._internal) return "";
        // Only an imported entry has no format: what a person typed here stays.
        if (!entry.entryFormat && PROGRAM_TAG.test(entry.text)) return PROGRAM;
        var from = sender(entry);
        if (entry.messageId && givenBack && givenBack.has(entry.messageId)) from.notes.push("not taken by the agent, given back");
        var pasted = Array.isArray(entry.pastes) ? entry.pastes : [];
        var text = [entry.text].concat(pasted).filter(Boolean).join("\n\n");
        return block(from.name, from.notes, entry._ts, text, pictures);
      }
      case "user_mention":
        return block(entry.fromName || "Person (name not recorded)", ["to " + (entry.targetName || "somebody")],
          entry._ts, [entry.text].concat(entry.pastes || []).filter(Boolean).join("\n\n"), pictures);
      case "mention_user":
        return block(entry.fromName || "Person (name not recorded)", ["to " + (entry.mateName || "an agent")],
          entry._ts, entry.text, pictures);
      case "mention_response":
        return block(entry.mateName || "Agent", ["agent"], entry._ts, entry.text, 0);
      case "tool_start":
        return "Tool: `" + (oneLine(entry.name).replace(/`/g, "'") || "unnamed") + "`\n\n";
      case "context_preview":
        return entry.tab && (entry.tab.screenshotFile || entry.tab.screenshotUrl) ? "Pictures left out: 1\n\n" : "";
    }
    return "";
  }

  return {
    push: function (recorded) {
      var entry = readableEntry(recorded);
      if (!entry) return "";
      if (entry.type === "delta") {
        if (!agentText.length) agentTs = entry._ts;
        agentText.push(entry.text);
        return "";
      }
      if (KINDS.indexOf(entry.type) === -1 && TURN_ENDS.indexOf(entry.type) === -1) return "";
      var before = agentBlock();
      var mine = own(entry);
      // Neighbouring entries of a program are one line.
      if (!before && mine === PROGRAM && last === mine) return "";
      if (before || mine) last = mine;
      return before + mine;
    },
    lost: function () {
      last = LOST;
      return agentBlock() + LOST;
    },
    end: function () {
      var out = agentBlock();
      return out || last !== null ? out : NOTHING;
    },
  };
}

// Most of a large record is tool output, so the kind a line names in its first
// bytes decides whether the rest of it is kept at all.
function isSkipped(head) {
  var named = /^\{"type":"([^"]*)"/.exec(head.toString("utf8", 0, 64));
  return !!named && KINDS.indexOf(named[1]) === -1 && TURN_ENDS.indexOf(named[1]) === -1;
}

// A record line as an entry, or null.
function parseLine(line) {
  try { return JSON.parse(line.toString("utf8")); } catch (e) { return null; }
}

// Offers each line that may matter, of the first `size` bytes of `fd`, to
// `each`, which may answer a promise. One buffer is read into throughout.
// Stops when `gone` says the reader left.
async function forEachLine(fd, size, gone, each) {
  var chunk = Buffer.alloc(CHUNK_BYTES);
  var pieces = [];
  var skipping = false;
  var position = 0;
  while (position < size && !gone()) {
    var got = await readAt(fd, chunk.subarray(0, Math.min(CHUNK_BYTES, size - position)), position);
    // Broken off: what is left must not pass for the whole.
    if (got === 0) throw new Error("the record became shorter while it was read");
    position += got;
    var read = chunk.subarray(0, got);
    var start = 0;
    while (start < got) {
      var newline = read.indexOf(10, start);
      var part = read.subarray(start, newline === -1 ? got : newline);
      if (!pieces.length && !skipping) skipping = isSkipped(part);
      if (newline === -1) {
        if (!skipping) pieces.push(Buffer.from(part));
        break;
      }
      if (!skipping) await each(pieces.length ? Buffer.concat(pieces.concat(part)) : part);
      pieces = [];
      skipping = false;
      start = newline + 1;
    }
  }
  // Bytes with no end within the size.
  if (pieces.length && !gone()) await each(Buffer.concat(pieces), true);
}

function send(res, text) {
  if (!text || res.destroyed || res.write(text)) return null;
  return new Promise(function (resolve) {
    function done() {
      res.removeListener("drain", done);
      res.removeListener("close", done);
      resolve();
    }
    res.on("drain", done);
    res.on("close", done);
  });
}

function fileName(title, date) {
  // Cut first: trimming a long run of dashes takes quadratic time.
  var cleaned = String(title || "").slice(0, 400).replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "");
  return (Array.from(cleaned).slice(0, 80).join("") || "session") + "-" + date + ".md";
}

// The record as it stands now: an open file and its size. A session the agent
// has not named yet has no record.
function openRecord(sm, session) {
  if (!session.cliSessionId) return null;
  sm.flushSessionBuffer(session);
  try {
    var fd = fs.openSync(sessionPathWithin(sm.sessionsDir, session.cliSessionId, ".jsonl"), "r");
    return { fd: fd, size: fs.fstatSync(fd).size };
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

async function writeExport(res, session, record, projectName, vendor) {
  var running = session.isProcessing;
  var agentName = session.agentName || (vendors.isKnown(vendor) ? vendors.get(vendor).displayName : "Assistant");
  var writer = createWriter(agentName, new Set(session.givenBack));
  await send(res, "# " + (escapeLine(session.title) || "Untitled session") + "\n\nProject: " + escapeLine(projectName) +
    "\nExported: " + when(Date.now()) + "\n\n" + PREFACE + "\n\n---\n\n");
  if (record) {
    await forEachLine(record.fd, record.size, function () { return res.destroyed; }, function (line, unended) {
      // While a session runs, an unended last line is still being written.
      if (unended ? running : !line.length) return null;
      var entry = parseLine(line);
      return send(res, entry ? writer.push(entry) : writer.lost());
    });
    await send(res, writer.end());
  } else {
    // Nothing of an unstored history is written; it only decides the wording.
    var held = createWriter(agentName);
    var shown = (session.history || []).map(held.push).join("") + held.end();
    await send(res, shown === NOTHING ? NOTHING : UNSAVED);
  }
  res.end();
}

// Answers the export route and returns true; false for any other request.
function handle(ctx, req, res, urlPath) {
  var at = urlPath.indexOf("?");
  if (req.method !== "GET" || (at === -1 ? urlPath : urlPath.slice(0, at)) !== ROUTE) return false;
  var query = new URLSearchParams(at === -1 ? "" : urlPath.slice(at + 1));
  var asked = query.get("session") || "";
  var session = /^\d+$/.test(asked) ? ctx.sm.sessions.get(Number(asked)) : null;
  var user = req._clagenticUser;
  var who = "project=" + logField(ctx.slug) + " session=" + logField(asked) +
    " user=" + logField(user ? user.username || user.id : "owner") + " time=" + new Date().toISOString();

  if (!session || !ctx.projectAccess.canReadSession(user, session, ctx.projectAccess.authOf(req)) ||
      (session.cliSessionId || "") !== (query.get("conversation") || "")) {
    console.log("[session-export] refused " + who);
    res.writeHead(404, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ error: REFUSAL }));
    return true;
  }

  var record = null;
  function failed(e) {
    console.error("[session-export] failed " + who + ": " + (e && e.code ? e.code : e && e.message));
    if (!res.headersSent) res.writeHead(500);
    // Broken off, so that a part of the file is never saved as the whole.
    res.destroy();
  }
  try {
    record = openRecord(ctx.sm, session);
    var name = fileName(session.title, new Date().toISOString().slice(0, 10));
    res.writeHead(200, {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": 'attachment; filename="' + name.replace(/[^\x20-\x7e]/g, "_") +
        "\"; filename*=UTF-8''" + encodeURIComponent(name),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
  } catch (e) {
    failed(e);
    return true;
  }
  console.log("[session-export] exported " + who);
  writeExport(res, session, record, ctx.getProjectName(), session.vendor || ctx.sm.defaultVendor)
    .catch(failed)
    .finally(function () { if (record) fs.closeSync(record.fd); });
  return true;
}

module.exports = { handle: handle, createWriter: createWriter, KINDS: KINDS, TURN_ENDS: TURN_ENDS };
