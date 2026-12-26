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
