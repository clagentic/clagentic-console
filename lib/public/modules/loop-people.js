// loop-people.js - who made a loop, who has it now, and the question asked
// before it becomes the reader's. The server decides who may do what.

import { store } from './store.js';

export var TAKEOVER_QUESTION = "This loop belongs to somebody else. If you go on, it becomes yours.";

export function isOthersLoop(rec) {
  var me = store.get('myUserId');
  return !!(me && rec && rec.personId && rec.personId !== me);
}

// True when the reader may go on: the loop is theirs already, or they said so.
export function confirmTakeover(rec) {
  return !isOthersLoop(rec) || window.confirm(TAKEOVER_QUESTION);
}

// Asked before a loop's text or settings are saved: whether the loop becomes
// the reader's, and then which schedules of other people run the same text.
export function confirmTextChange(rec, records, filesId) {
  if (!confirmTakeover(rec)) return false;
  var others = records.filter(function (r) { return r.source === "schedule" && r.linkedTaskId === filesId && isOthersLoop(r); });
  if (!others.length) return true;
  var names = others.map(function (r) { return "- " + r.name + (r.takenBy || r.madeBy ? ", " + (r.takenBy || r.madeBy) : ""); });
  return window.confirm("Schedules of other people use this text and stay with them:\n" + names.join("\n") +
    "\nThey run the changed text from then on, or, where each person has an account of their own on this machine, once that person has agreed to it. Save?");
}

// One line of names for a list entry; empty when the record names nobody.
export function loopPeopleText(rec) {
  var parts = [];
  if (rec.madeBy) parts.push("Made by " + rec.madeBy);
  if (rec.takenBy) {
    parts.push("Taken over by " + rec.takenBy + (rec.takenAt ? " on " + new Date(rec.takenAt).toLocaleString() : ""));
  }
  // A version without this field switches a schedule on and leaves the name.
  if (rec.pausedBy && rec.enabled !== true) parts.push("Paused by " + rec.pausedBy);
  if (rec.stoppedBy) parts.push("Stopped by " + rec.stoppedBy);
  return parts.join(" · ");
}
