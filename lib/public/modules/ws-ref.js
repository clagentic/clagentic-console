// ws-ref.js - Shared WebSocket reference
// Infrastructure singleton, not state. Lives outside the store.

import { store } from './store.js';

var _ws = null;

export function getWs() { return _ws; }
export function setWs(v) { _ws = v; }

function sendWith(ws, payload, quiet) {
  if (!ws || ws.readyState !== 1) return false;
  var body = typeof payload === "string" ? payload : JSON.stringify(payload);
  if (quiet && typeof ws._sendRaw === "function") {
    ws._sendRaw(body);
    return true;
  }
  ws.send(body);
  return true;
}

export function sendWs(payload) {
  return sendWith(_ws, payload, false);
}

export function sendWsQuiet(payload) {
  return sendWith(_ws, payload, true);
}

// From a press that asks for another session, and from every new connection,
// until the server names the session, what a person writes or stops stays here.
var asked = []; // not yet named: an id, null where the server picks, 0 for a new connection
var timer = null;
var refused = false; // a send was refused since the page began to wait
export function noteRefused() { refused = true; }
export function wasRefused() { return refused; }
// An ordinary change on a line of 2 s each way takes about half of this.
var SET_TIME_MS = 8000;

export function isWaiting() { return asked.length > 0; }
export function waitForConnection() { clearTimeout(timer); asked = [0]; }

export function noteAsking(data, anew) {
  var f = JSON.parse(data);
  var picks = /^(new|resume|fork)_session$/.test(f.type) ||
    /delete_session/.test(f.type) && (f.sessionIds || [f.id]).indexOf(store.get('activeSessionId')) !== -1;
  if (!picks && f.type !== "switch_session") return;
  asked.push(picks ? null : f.id);
  clearTimeout(timer);
  timer = setTimeout(function () { if (isWaiting()) anew(); }, SET_TIME_MS);
}

export function heard(id) {
  asked.splice(0, (asked.indexOf(id) + 1) || asked.findIndex(function (a) { return !a; }) + 1);
  refused = false;
}
