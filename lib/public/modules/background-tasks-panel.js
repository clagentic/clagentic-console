// background-tasks-panel.js - what the session is running in the background
// (a background command, a Monitor, a subagent, a workflow), with a Stop for
// each and a Stop all. The server owns the list and sends the whole current
// list on every change and when this page starts viewing the session
// (lib/session-task-panel.js); the panel is drawn from that list in the store
// and never from the events that changed it, so a page that missed any of them
// shows what a page that saw them all shows.
//
// Stop ends that one task and the session runs on. Stop all is the one action
// here that ends the session.

import { store } from './store.js';
import { sendWs } from './ws-ref.js';
import { openSubagentList } from './subagent-view.js';

var PANEL_ID = "bg-tasks-panel";
var ELAPSED_TICK_MS = 1000;

// The SDK's task types, as the panel names them. A type it does not know is
// shown as it came, never hidden.
var TYPE_LABELS = {
  local_bash: "Command",
  local_agent: "Agent",
  monitor_mcp: "Monitor",
  local_workflow: "Workflow",
};

export function taskTypeLabel(type) {
  if (typeof type !== "string" || !type) return "Task";
  return TYPE_LABELS[type] || type;
}

export function formatElapsed(ms) {
  var secs = Math.max(0, Math.floor(ms / 1000));
  if (secs < 60) return secs + "s";
  var mins = Math.floor(secs / 60);
  if (mins < 60) return mins + "m " + (secs % 60) + "s";
  return Math.floor(mins / 60) + "h " + (mins % 60) + "m";
}

function el(tag, className, text) {
  var node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(className, text, title, onClick) {
  var b = el("button", className, text);
  b.type = "button";
  if (title) b.title = title;
  b.addEventListener("click", onClick);
  return b;
}

/**
 * Draw the task list into container; exported for tests.
 * @param {Element} container
 * @param {{id: string, type: ?string, label: string, started: number, status: string}[]} tasks
 * @param {{send: function(object): boolean, openSubagents: function(), now: number}} host
 */
export function renderTaskPanel(container, tasks, host) {
  container.textContent = "";
  if (!tasks.length) {
    container.classList.add("hidden");
    return;
  }
  container.classList.remove("hidden");

  var header = el("div", "bgt-header");
  header.appendChild(el("span", "bgt-title", "Background tasks"));
  header.appendChild(el("span", "bgt-count", String(tasks.length)));
  header.appendChild(button("bgt-subagents", "Subagents", "Browse this session's subagents and read their transcripts", host.openSubagents));
  if (tasks.length >= 2) {
    header.appendChild(button("bgt-stop-all", "Stop all",
      "Ends the session's current turn and every task it is running", function () { host.send({ type: "stop_all_tasks" }); }));
  }
  container.appendChild(header);

  var list = el("div", "bgt-list");
  tasks.forEach(function (t) {
    var row = el("div", "bgt-row");
    row.dataset.taskId = t.id;
    row.appendChild(el("span", "bgt-type", taskTypeLabel(t.type)));
    row.appendChild(el("span", "bgt-label", t.label));
    var elapsed = el("span", "bgt-elapsed", formatElapsed(host.now - t.started));
    elapsed.dataset.started = String(t.started);
    row.appendChild(elapsed);
    var stop = button("bgt-stop", "Stop", "Stop this task; the session keeps running", function () {
      stop.disabled = true;
      stop.textContent = "Stopping...";
      if (host.send({ type: "stop_task", taskId: t.id }) === false) {
        stop.disabled = false;
        stop.textContent = "Stop";
      }
    });
    row.appendChild(stop);
    list.appendChild(row);
  });
  container.appendChild(list);
}

/** The elapsed times only: no list change, no redraw of the rows. */
export function refreshElapsed(container, now) {
  var spans = container.querySelectorAll(".bgt-elapsed");
  for (var i = 0; i < spans.length; i++) {
    spans[i].textContent = formatElapsed(now - Number(spans[i].dataset.started));
  }
}

// Runs only while there are tasks to time, so an idle page keeps no timer.
var elapsedTimer = null;

function setElapsedTimer(on) {
  if (on && elapsedTimer === null) {
    elapsedTimer = setInterval(function () {
      var container = document.getElementById(PANEL_ID);
      if (container) refreshElapsed(container, Date.now());
    }, ELAPSED_TICK_MS);
  } else if (!on && elapsedTimer !== null) {
    clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
}

function draw() {
  var tasks = store.get("backgroundTasks") || [];
  setElapsedTimer(tasks.length > 0);
  var container = document.getElementById(PANEL_ID);
  if (!container) return;
  renderTaskPanel(container, tasks, {
    send: sendWs,
    openSubagents: openSubagentList,
    now: Date.now(),
  });
}

export function initBackgroundTasksPanel() {
  store.subscribe(["backgroundTasks"], draw);
  draw();
}

/** The server's background_tasks message: the list for the session on screen. */
export function handleBackgroundTasks(msg) {
  if (msg.localId !== store.get("activeSessionId")) return;
  store.set({ backgroundTasks: Array.isArray(msg.tasks) ? msg.tasks : [] });
}

/** A session switch starts from an empty list; the server sends the new session's own. */
export function resetBackgroundTasks() {
  store.set({ backgroundTasks: [] });
}
