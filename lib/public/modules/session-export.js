// session-export.js - "Export conversation" of the session menu: the question,
// the request and the download. The file is made by lib/session-export.js. It
// is asked for with fetch, so that a refusal is a sentence on this page and not
// an empty tab.

import { showConfirm } from './app-misc.js';
import { showToast } from './utils.js';
import { store } from './store.js';

var QUESTION = "Save this conversation as a Markdown file?\n\n" +
  "The file holds the conversation as written, including anything secret in it.\n\n" +
  "Left out: what tools were given and returned, thinking, plans put up for approval, subagents' work, permission questions and answers, pictures, " +
  "commands typed with ! and their output, identity details and diagnostics. Tools are named.";
var UNAVAILABLE = "This session is not available.";
var FAILED = "The conversation could not be saved.";

function save(blob, disposition) {
  var named = /filename\*=UTF-8''([^;]+)/.exec(disposition || "");
  var link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = named ? decodeURIComponent(named[1]) : "session.md";
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Not at once: some browsers read the data after the click has returned.
  setTimeout(function () { URL.revokeObjectURL(link.href); }, 60000);
}

async function download(url) {
  try {
    var res = await fetch(url, { redirect: "manual" });
    if (res.ok) {
      save(await res.blob(), res.headers.get("Content-Disposition"));
      return;
    }
    // A person who lost the project is sent to the start page instead.
    var refused = res.type === "opaqueredirect" || res.status === 401 || res.status === 403 || res.status === 404;
    showToast(refused ? UNAVAILABLE : FAILED, "error");
  } catch (e) {
    console.error("[session-export]", e);
    showToast(FAILED, "error");
  }
}

/**
 * Asks, then saves the conversation. `conversationId` is the session's lasting
 * id as the list showed it: the number alone is handed out anew after a restart.
 */
export function exportSession(sessionId, conversationId) {
  var url = (store.get('basePath') || "") + "api/session-export?session=" + encodeURIComponent(sessionId) +
    "&conversation=" + encodeURIComponent(conversationId || "");
  showConfirm(QUESTION, function () { download(url); }, "Export", false);
}
