"use strict";

// Background tasks (a command, a monitor, a sub-agent, a workflow) as items.
// The session's task panel already carries the whole current list on every
// change (lib/session-task-panel.js); this producer is told that same list and
// keeps one item per task: running while the task is in the list, done in Recent
// when it leaves it. A session's tasks are its owner's alone.

var itemLib = require("../item");
var scope = require("./scope");

function taskId(slug, session, taskKey) {
  return itemLib.idFor("task", "background", slug, session.localId, taskKey);
}

/**
 * @param {object} feed the feed (put, list).
 */
function createTaskProducer(feed) {
  /**
   * @param {string} slug the project.
   * @param {object} session
   * @param {{id: string, type: ?string, label: string, started: number}[]} tasks
   *   the session's live tasks, as the panel lists them.
   */
  function tasksChanged(slug, session, tasks) {
    var base = scope.sessionScope(slug, session);
    var live = new Set();
    tasks.forEach(function (task) {
      var id = taskId(slug, session, task.id);
      live.add(id);
      feed.put(Object.assign({}, base, {
        id: id,
        source: "task",
        kind: "background",
        state: "running",
        title: task.label,
        detail: task.type || "",
        createdAt: task.started,
      }));
    });
    // A task that left the list has ended.
    var mine = itemLib.idFor("task", "background", slug, session.localId) + ":";
    feed.list(function (item) {
      return item.state === "running" && item.id.indexOf(mine) === 0 && !live.has(item.id);
    }).forEach(function (item) {
      feed.put(Object.assign({}, item, { state: "done" }));
    });
  }

  return { tasksChanged: tasksChanged };
}

module.exports = { createTaskProducer: createTaskProducer };
