// activity-strip.js - one line above the message box for what the session has
// pending: its armed scheduled inputs and its running background tasks. The line
// says how many of each and when the next input fires; expanding it shows the
// rows in place (the scheduled rows from scheduled-outbox.js, the task list from
// background-tasks-panel.js) with their own actions. On a phone it starts
// collapsed, so the chat keeps the screen.

import { store } from './store.js';
import { formatElapsed } from './background-tasks-panel.js';
import { scheduledOutboxSummary, onScheduledOutboxChange } from './scheduled-outbox.js';

var STRIP_ID = "activity-strip";
var TOGGLE_ID = "activity-strip-toggle";
var SUMMARY_ID = "activity-strip-summary";
// The same width the stylesheets call a phone.
var PHONE_MAX_WIDTH = 768;

// Set once the person uses the toggle; until then the viewport decides.
var chosenExpanded = null;

function isNarrow() {
  return typeof window !== "undefined" && window.innerWidth <= PHONE_MAX_WIDTH;
}

function plural(n, one, many) {
  return n + " " + (n === 1 ? one : many);
}

/**
 * The line's text. Pure, exported for tests.
 * @param {{count: number, nextAt: ?number}} scheduled  the armed inputs
 * @param {number} tasks  running background tasks
 * @param {number} now  ms since the epoch
 * @returns {string} empty when there is nothing to say
 */
export function summaryText(scheduled, tasks, now) {
  var parts = [];
  if (scheduled.count > 0) {
    var text = plural(scheduled.count, "scheduled input", "scheduled inputs");
    if (scheduled.nextAt !== null) text += ", next in " + formatElapsed(scheduled.nextAt - now);
    parts.push(text);
  }
  if (tasks > 0) parts.push(plural(tasks, "background task", "background tasks") + " running");
  return parts.join(" · ");
}

function setExpanded(strip, expanded) {
  strip.classList.toggle("is-collapsed", !expanded);
  var toggle = document.getElementById(TOGGLE_ID);
  if (toggle) toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
}

/** Repaints the line and shows or hides the strip; the rows are drawn by their own modules. */
export function refreshActivityStrip(now) {
  var strip = document.getElementById(STRIP_ID);
  if (!strip) return;
  var tasks = (store.get("backgroundTasks") || []).length;
  var text = summaryText(scheduledOutboxSummary(), tasks, now == null ? Date.now() : now);
  var summary = document.getElementById(SUMMARY_ID);
  if (summary) summary.textContent = text;
  strip.classList.toggle("hidden", text === "");
  setExpanded(strip, chosenExpanded === null ? !isNarrow() : chosenExpanded);
}

export function initActivityStrip() {
  var toggle = document.getElementById(TOGGLE_ID);
  if (toggle) {
    toggle.addEventListener("click", function () {
      var strip = document.getElementById(STRIP_ID);
      if (!strip) return;
      chosenExpanded = strip.classList.contains("is-collapsed");
      setExpanded(strip, chosenExpanded);
    });
  }
  onScheduledOutboxChange(refreshActivityStrip);
  store.subscribe(["backgroundTasks"], function () { refreshActivityStrip(); });
  refreshActivityStrip();
}
