// login-command.js - starts an agent's sign-in from a "not logged in" notice (its
// prompt banner and its Needs-you row in the Activity tray).

import { store } from './store.js';
import { loginCommandFor, defaultVendorId } from './vendor-registry.js';
import { getWs } from './ws-ref.js';
import { openTerminal } from './terminal.js';
import { newTermRequestId } from './pending-term-request.js';

/**
 * Which agent a not-logged-in notice is about and the command that signs in to
 * it: the notice's own, else the registry's for that agent.
 * @param {?object} msg  an auth_required message or a sign-in feed item
 * @returns {{vendor: string, loginCommand: string}}
 */
export function authLoginFor(msg) {
  var meta = (msg && msg.meta) || {};
  var vendor = (msg && msg.vendor) || meta.vendor || defaultVendorId();
  var loginCommand = (msg && msg.loginCommand) || meta.loginCommand || loginCommandFor(vendor);
  return { vendor: vendor, loginCommand: loginCommand };
}

/** Opens a terminal running the agent's login command. */
export function startLoginCommand(loginCommand, vendor) {
  var ws = getWs();
  if (!ws || ws.readyState !== 1 || !loginCommand) return;
  var termCommand = loginCommand + "\n";
  // The terminal that answers this request id is this login's: marking it
  // makes its output, and only its output, feed the sign-in panel.
  var requestId = newTermRequestId();
  store.set({ pendingTermCommand: termCommand, pendingLoginVendor: vendor || "", pendingTermRequestId: requestId });
  ws.send(JSON.stringify({ type: "term_create", cols: 80, rows: 24, requestId: requestId }));
  openTerminal();
}
