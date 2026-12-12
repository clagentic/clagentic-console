// session-archive.js - what the desktop list and the phone list share about
// archived sessions: which entries are archived, the open/closed state of the
// Archived section, the Archive / Unarchive menu item's state and the message
// that archives. An archived session keeps its file; it only moves out of the
// main list into the Archived section.

import { store } from './store.js';
import { getWs } from './ws-ref.js';
import { capabilityGateFor, defaultVendorId } from './vendor-registry.js';

var archivedOpen = false;

// Loop sessions are drawn in their own groups and are never archived from the list.
export function isArchivedListed(s) {
  return !!(s && s.archived && !(s.loop && s.loop.loopId));
}

/** Splits a session list into what the main list shows and what the Archived section holds. */
export function splitArchived(sessions) {
  var main = [];
  var archived = [];
  (sessions || []).forEach(function (s) {
    if (isArchivedListed(s)) archived.push(s);
    else main.push(s);
  });
  return { main: main, archived: archived };
}

export function isArchivedOpen() {
  return archivedOpen;
}

export function toggleArchivedOpen() {
  archivedOpen = !archivedOpen;
  return archivedOpen;
}

/**
 * The Archive / Unarchive item of a session's menu. Archive is gated on the
 * session's OWN agent (sessionArchive), shown disabled with the ledger's reason
 * when it cannot; Unarchive is always offered for an archived session.
 * @returns {{archived: boolean, label: string, enabled: boolean, reason: string}}
 */
export function archiveMenuState(s) {
  if (s && s.archived) return { archived: true, label: "Unarchive", enabled: true, reason: "" };
  var gate = capabilityGateFor((s && s.vendor) || defaultVendorId(), "sessionArchive");
  return { archived: false, label: "Archive", enabled: gate.enabled, reason: gate.reason };
}

export function sendSessionArchive(sessionId, archived) {
  var ws = getWs();
  if (ws && store.get('connected')) {
    ws.send(JSON.stringify({ type: archived ? "archive_session" : "unarchive_session", id: sessionId }));
  }
}

/** The button that opens and closes the Archived section. */
export function createArchivedToggle(count, className, onToggle) {
  var btn = document.createElement("button");
  btn.className = className;
  btn.setAttribute("aria-expanded", archivedOpen ? "true" : "false");
  btn.textContent = (archivedOpen ? "Hide archived (" : "Archived (") + count + ")";
  btn.addEventListener("click", function () {
    toggleArchivedOpen();
    onToggle();
  });
  return btn;
}
