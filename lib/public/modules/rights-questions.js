// rights-questions.js - what the page asks before a change takes something away
// from somebody: the words, and the confirmation they are asked in. The server
// ends what runs when the change is saved (lib/rights.js); these say so first.

import { showConfirm } from './app-modals.js';

var BACK_WITH_ACCESS = "Nothing is deleted, and it can be started again when the access is back.";
var LOSERS = "What is running there in the name of people who lose access stops. " + BACK_WITH_ACCESS;

// The permissions under which something can be running.
var RUNNING = ["terminal", "scheduledTasks"];

/**
 * Ask, and go on only on yes. Every other way out of the question calls onNo,
 * where the control is put back to what is in force.
 */
export function askBeforeTaking(question, okLabel, onYes, onNo) {
  showConfirm(question, onYes, okLabel, true, null, onNo);
}

export function listed(names) {
  if (names.length < 2) return names.join("");
  return names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
}

export function removeUserQuestion(name) {
  return "Remove " + name + "? This cannot be undone. What is running in their name stops. Their sessions stay, and nothing in them is deleted.";
}

export function removeFromProjectQuestion(names, project) {
  return "Remove " + listed(names) + " from " + project + "? What is running there in their name stops. " + BACK_WITH_ACCESS;
}

export function makePrivateQuestion(project) {
  return "Make " + project + " private? " + LOSERS;
}

// `to` is null when the project is left without an owner.
export function changeOwnerQuestion(project, from, to) {
  var asked = to ? "Change the owner of " + project + " from " + from + " to " + to + "? "
    : "Remove " + from + " as the owner of " + project + "? ";
  return asked + LOSERS;
}

// `taken` is a list of { key, label }.
export function takePermissionsQuestion(name, taken) {
  var labels = taken.map(function (p) { return p.label; });
  var running = taken.filter(function (p) { return RUNNING.indexOf(p.key) !== -1; }).map(function (p) { return p.label; });
  var them = labels.length > 1 ? "them" : "it";
  var text = "Take " + listed(labels) + " away from " + name + "?";
  if (running.length < labels.length) text += " They can no longer use " + them + ".";
  if (!running.length) return text;
  var what = running.length < labels.length ? listed(running) : them;
  return text + " What is running with " + what + " in their name stops. Nothing is deleted, and it can be started again when the permission is back.";
}

// `to` is empty when the account is removed.
export function linuxAccountQuestion(name, from, to) {
  var asked = to
    ? "Change the Linux account of " + name + " from " + from + " to " + to + "? What is running under " + from
    : "Take the Linux account " + from + " away from " + name + "? What is running under it";
  return asked + " in their name stops. Nothing is deleted, and it can be started again.";
}
