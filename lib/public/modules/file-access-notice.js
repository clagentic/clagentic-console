// file-access-notice.js - what the page says when the access to a project's
// files did not follow a change of who has access to it: one card that stays
// until it is closed, also when the page is loaded again.

import { showOverlay } from './overlay.js';
import { cardsBySource } from './overlay-stack.js';
import { listed } from './rights-questions.js';
import { store } from './store.js';

var KEY = "clagentic-console-file-access";

function sentences(told, project) {
  var lines = [];
  (told.kept || []).forEach(function (entry) {
    lines.push(listed(entry.people) + " can still open the files of " + project + " on this host.",
      "The access could not be taken away: " + entry.reason.replace(/\.$/, "") +
      ". When that is solved, add them to the project and remove them again.");
  });
  (told.notGiven || []).forEach(function (entry) {
    var why = project + ": " + entry.reason.replace(/\.$/, "") + ".";
    lines.push(entry.people.length ? listed(entry.people) + " did not get access to the files of " + why
      : "It could not be checked who has access to the files of " + why);
  });
  if (told.leftOut) {
    var one = told.leftOut.count === 1;
    lines.push(told.leftOut.count + (one ? " file of " : " files of ") + project +
      (one ? " belongs to another account and was not shared: " : " belong to other accounts and were not shared, for example ") +
      told.leftOut.entries.map(function (entry) { return entry.name + " (" + entry.owner + ")"; }).join(", ") +
      ". To share " + (one ? "it" : "one") + ", give it to the project's owner with chown.");
  }
  return lines;
}

/** Who can still open a project's files after its removal, for the question. */
export function stillOpenText(still) {
  if (!still) return "";
  var more = still.count - still.people.length;
  return listed(more > 0 ? still.people.concat(more + " more") : still.people) +
    " can still open its files on this host afterwards. If you do not want that, " +
    (still.public ? "make it private first." : "take them off the project first.");
}

// The cards not closed yet, of everybody who used this tab.
function stored() {
  try {
    return JSON.parse(window.sessionStorage.getItem(KEY)) || [];
  } catch (e) {
    console.warn("[file-access-notice] the cards cannot be read back: " + e.message);
    return [];
  }
}

function keep(entries) {
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify(entries));
  } catch (e) {
    console.warn("[file-access-notice] the card will not survive a reload: " + e.message);
  }
}

function draw(entry) {
  showOverlay({
    kind: "toast", severity: "warn", className: "file-access-notice", source: "file-access",
    // The stack keeps it, and shows the other cards beside it as ever.
    attrs: { "data-overlay-beside": "true" },
    content: entry.lines.map(function (line) {
      var el = document.createElement("div");
      el.className = "overlay-text";
      el.textContent = line;
      return el;
    }),
    onDismiss: function () {
      keep(stored().filter(function (other) { return JSON.stringify(other) !== JSON.stringify(entry); }));
    },
  });
}

/** Say what `fileAccess`, the field of an answer, holds. Nothing without it. */
export function showFileAccess(fileAccess, project) {
  if (!fileAccess) return;
  var entry = { user: store.get('myUserId') || null, lines: sentences(fileAccess, project) };
  keep(stored().concat(entry));
  draw(entry);
}

/** Draw the cards of the person signed in that are not closed and not shown. */
export function restoreFileAccessNotices() {
  var me = store.get('myUserId') || null;
  var shown = cardsBySource("file-access").map(function (card) { return card.textContent; });
  stored().forEach(function (entry) {
    if (entry.user === me && shown.indexOf(entry.lines.join("")) === -1) draw(entry);
  });
}
