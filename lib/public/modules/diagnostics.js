// diagnostics.js - the Diagnostics panel: a passive log of the diagnostic events
// the backend sends.
//
// Consumes { type:'diagnostic', severity:'info'|'warning'|'error', source:string, message:string,
//            actionable?:{label:string, action:string} } messages from the backend.
//
// Contract:
//   - The message arrives via sendAndRecord when it belongs to a session, so it is
//     persisted in that session's history.
//   - Diagnostics can arrive from any source (CLI stderr, the settings preflight).
//   - A diagnostic raises no pop-up at any severity: it lands in the panel, and the
//     button's badge counts it. What interrupts is a prompt's banner
//     (app-notifications.js); what needs a decision is a row in the Activity tray
//     (the build-update offer's confirm step is held by build-offer.js).
//
// Public surface:
//   initDiagnostics()              - call once on page load (wires up the panel button)
//   addDiagnostic(msg)             - call from processMessage case 'diagnostic'
//   retractDiagnostics(source)     - the condition no longer holds
//   formatDiagnosticSource(source) - pure helper, exported for tests
//
// The panel is the shared list panel (list-panel.js), the same one the Activity
// button opens; this module supplies its rows.
//
// Dismiss / clear-all: diagnostics are client-side-only session state - there is
// no backend message type or persistence for them. Dismissing here only ever
// mutates the in-memory `diagnostics` array and the panel; a page reload starts
// with an empty list, and a dismissed diagnostic can legitimately reappear if the
// next settings-preflight run re-emits the same underlying condition.

import { formatDiagnosticSource as _formatSource } from './diagnostic-format.js';
import { createListPanel, rowDismissButton } from './list-panel.js';
import { setBuildConfirm, clearBuildConfirm } from './build-offer.js';

// The build-update offer: the daemon sends the confirm step of a restart request
// as a diagnostic carrying the offer's one-use token. It is a step of the offer's
// row in the Activity tray, not an entry of this log.
var BUILD_NOTICE_SOURCE = 'build-update';
var CONFIRM_BUILD_UPDATE = 'confirm_build_update_restart';

// --- Module state ---
var diagnostics = [];   // [{id, severity, source, message, actionable, ts}]
var diagPanel = null;
var panelBadgeEl = null;

// Stable per-entry identity so a specific rendered item can be located and
// removed on dismiss. The array otherwise carries no unique key.
var _nextDiagnosticId = 1;

// Severity priority (higher = more prominent).
var SEVERITY_ORDER = { error: 2, warning: 1, info: 0 };

// Dedup window for repeated diagnostics. Two independent emitters (CLI-stderr
// capture + deterministic settings-preflight runPreflight()) can legitimately
// produce a diagnostic for the same underlying condition. Identity is
// (source, scope, message): scope is included because runPreflight()
// intentionally emits one diagnostic per settings file (user vs project) - those
// are distinct conditions and must NOT be deduped together.
var DEDUP_WINDOW_MS = 5000;
var _recentDiagnosticKeys = Object.create(null); // key -> last-seen timestamp (ms)

function _diagnosticKey(msg) {
  return (msg.source || "") + "|" + (msg.scope || "") + "|" + (msg.message || "");
}

/**
 * True when an equivalent diagnostic (same source+scope+message) was already
 * recorded within DEDUP_WINDOW_MS. Also prunes the key's prior timestamp so
 * the map does not grow unbounded across a long session.
 */
function _isDuplicateDiagnostic(msg, now) {
  var key = _diagnosticKey(msg);
  var last = _recentDiagnosticKeys[key];
  _recentDiagnosticKeys[key] = now;
  return typeof last === "number" && (now - last) < DEDUP_WINDOW_MS;
}

// ============================================================
// Init
// ============================================================

export function initDiagnostics() {
  panelBadgeEl = document.getElementById("diagnostics-panel-badge");
  // The topbar button toggles the panel; the close control, outside click and
  // Escape are the shared component's and the open-menu registry's.
  diagPanel = createListPanel({
    id: "diagnostics-panel",
    title: "Diagnostics",
    emptyText: "No diagnostics this session.",
    clearLabel: "Clear all diagnostics",
    closeLabel: "Close diagnostics panel",
    opener: document.getElementById("diagnostics-panel-btn"),
    rowKey: function (entry) { return entry.id; },
    renderRow: _diagnosticRow,
    onClear: clearAllDiagnostics,
    newestLast: true,
  });
  _syncPanel();
  _updateBadge();
}

// The panel lists the entries in `diagnostics`; every change to that array
// ends here.
function _syncPanel() {
  if (diagPanel) diagPanel.sync(diagnostics);
}

// ============================================================
// Public: add a diagnostic
// ============================================================

export function addDiagnostic(msg) {
  // The confirm step of a restart request is the offer's, not a log entry.
  if (msg.source === BUILD_NOTICE_SOURCE && _actionOf(msg) === CONFIRM_BUILD_UPDATE) {
    setBuildConfirm({ message: msg.message || "", buildUpdate: msg.buildUpdate || null });
    return;
  }
  var now = _arrivalTime(msg);

  // The same condition can arrive via two independent emitters (CLI-stderr
  // capture + deterministic preflight): collapse to a single visible entry.
  if (_isDuplicateDiagnostic(msg, now)) return;

  diagnostics.push({
    severity: msg.severity || "info",
    source: msg.source || "",
    scope: msg.scope || "",
    message: msg.message || "",
    actionable: msg.actionable || null,
    ts: now,
    id: _nextDiagnosticId++,
  });
  _syncPanel();
  _updateBadge();
}

// A persistent state (a restart pending) is stated once however many times and
// from however many paths it arrives, so a repeat replaces its entry. The
// retraction happens before the duplicate check so the replaced entry's text is
// no longer on record as seen. Returns the arrival time.
function _arrivalTime(msg) {
  if (msg.persistent === true) retractDiagnostics(msg.source || "");
  return Date.now();
}

function _actionOf(entry) {
  return entry && entry.actionable && entry.actionable.action ? entry.actionable.action : "";
}

/**
 * Withdraws every diagnostic from one source: the condition it reported no
 * longer holds. Used when the daemon adopts the installed build while an update
 * offer is on screen (its confirm step goes with it).
 */
export function retractDiagnostics(source) {
  if (!source) return;
  if (source === BUILD_NOTICE_SOURCE) clearBuildConfirm();
  var removed = [];
  diagnostics = diagnostics.filter(function (entry) {
    if (entry.source !== source) return true;
    removed.push(entry);
    return false;
  });
  // A repeat of the same condition must show again, not be taken for a duplicate.
  Object.keys(_recentDiagnosticKeys).forEach(function (key) {
    if (key.indexOf(source + "|") === 0) delete _recentDiagnosticKeys[key];
  });
  if (removed.length) {
    _syncPanel();
    _updateBadge();
  }
}

// Re-export the pure formatter so callers that import from this module
// can reach it without a second import. Tests should import from
// diagnostic-format.js directly (no DOM deps there).
export { formatDiagnosticSource } from './diagnostic-format.js';

// ============================================================
// Panel
// ============================================================

// A diagnostic's row in the shared list panel.
function _diagnosticRow(entry) {
  var item = document.createElement("div");
  item.className = "list-panel-row diagnostics-item diagnostics-item-" + entry.severity;
  item.setAttribute("data-diag-id", String(entry.id));

  // Icon strip: severity pill.
  var meta = document.createElement("div");
  meta.className = "diagnostics-item-meta";

  var sevEl = document.createElement("span");
  sevEl.className = "diagnostics-sev-badge diagnostics-sev-" + entry.severity;
  sevEl.setAttribute("aria-label", "Severity: " + entry.severity);
  sevEl.textContent = entry.severity;

  var srcEl = document.createElement("span");
  srcEl.className = "diagnostics-source";
  srcEl.textContent = _formatSource(entry.source, entry.scope);

  meta.appendChild(sevEl);
  meta.appendChild(srcEl);

  var msgEl = document.createElement("div");
  msgEl.className = "diagnostics-message diagnostic-multiline";
  msgEl.textContent = entry.message;

  item.appendChild(meta);
  item.appendChild(msgEl);

  // What would fix it, as words: the log carries no action of its own.
  if (entry.actionable && entry.actionable.label) {
    var hintEl = document.createElement("div");
    hintEl.className = "diagnostics-actionable";
    var hintText = document.createElement("span");
    hintText.className = "diagnostics-actionable-text";
    hintText.textContent = entry.actionable.label;
    hintEl.appendChild(hintText);
    item.appendChild(hintEl);
  }

  item.appendChild(rowDismissButton({
    label: "Dismiss this diagnostic",
    className: "diagnostics-item-dismiss",
    onClick: function () { dismissDiagnostic(entry.id); },
  }));
  return item;
}

// ============================================================
// Dismiss / clear-all (client-side only - see module header note)
// ============================================================

/**
 * Remove a single diagnostic by id from both the in-memory array and the
 * panel list, then refresh the badge. No-op if the id is unknown
 * (e.g. a stale dismiss click racing a clear-all).
 */
function dismissDiagnostic(id) {
  var idx = -1;
  for (var i = 0; i < diagnostics.length; i++) {
    if (diagnostics[i].id === id) { idx = i; break; }
  }
  if (idx === -1) return;
  diagnostics.splice(idx, 1);
  _syncPanel();
  _updateBadge();
}

/**
 * Empty the diagnostics array and panel list (the panel shows its empty
 * state) and hide the badge. There is no websocket round-trip: diagnostics have
 * no server-side dismiss contract (see module header note).
 */
function clearAllDiagnostics() {
  diagnostics = [];
  _syncPanel();
  _updateBadge();
}

// ============================================================
// Badge
// ============================================================

function _updateBadge() {
  if (!panelBadgeEl) return;
  var count = diagnostics.length;
  if (count === 0) {
    panelBadgeEl.classList.add("hidden");
    return;
  }
  // Show count; cap at 99.
  panelBadgeEl.textContent = count > 99 ? "99+" : String(count);
  panelBadgeEl.classList.remove("hidden");

  // Badge color reflects the highest-severity diagnostic in the list.
  panelBadgeEl.className = "diagnostics-panel-badge";
  var maxSev = "info";
  for (var i = 0; i < diagnostics.length; i++) {
    if (SEVERITY_ORDER[diagnostics[i].severity] > SEVERITY_ORDER[maxSev]) {
      maxSev = diagnostics[i].severity;
    }
  }
  panelBadgeEl.classList.add("diagnostics-badge-" + maxSev);
}
