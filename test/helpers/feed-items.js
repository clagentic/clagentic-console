"use strict";
// Test helper, not a test file: activity feed items as the server sends them to
// a viewer (lib/activity-feed/item.js toWire), for the page's tests.

var seq = 0;

/** A finished item (Recent): a loop that ended, unless overridden. */
function item(over) {
  seq += 1;
  return Object.assign({
    id: "task:loop:proj-b:" + seq, source: "task", kind: "loop", slug: "proj-b", sessionId: "7", requestId: null, audience: "owner",
    state: "done", needsAttention: false, actionable: ["open"], title: "Loop " + seq, detail: "done", dueAt: null,
    createdAt: 1000 + seq, updatedAt: 1000 + seq, expiresAt: null, notifyType: "loop_complete", category: "loop", meta: null, acked: false,
  }, over);
}

/** A permission prompt. */
function prompt(id, over) {
  return item(Object.assign({
    id: id, source: "prompt", kind: "permission", requestId: "r-" + id, state: "waiting", needsAttention: true,
    title: "Run Bash", detail: "", notifyType: "permission_request", category: "approval",
    meta: { requestId: "r-" + id, kind: "permission", toolName: "Bash", toolInput: { command: "ls" } },
  }, over));
}

/** What the server sends a connecting viewer. */
function snapshot(items, at) {
  return { type: "activity_snapshot", at: at || 5000, items: items };
}

module.exports = { item: item, prompt: prompt, snapshot: snapshot };
