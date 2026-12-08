// message-registry.js - WebSocket message-type handler registry (leaf module).
//
// Domain modules (filebrowser.js, server-settings.js, ...) register the message
// types they own here at their own module load, and app-messages.js dispatches
// through it. The registry has no imports, so it is always evaluated before any
// module that registers into it and no domain module has to import the router.

var handlers = Object.create(null);

/**
 * Register one or more message-type handlers. Safe to call multiple times for
 * the same type: each call appends, so two modules can both react to one
 * broadcast without either importing the other. Handlers run in registration
 * order.
 *
 * @param {Object<string, function(Object): void>} map - type -> handler
 */
export function registerHandlers(map) {
  Object.keys(map).forEach(function (type) {
    if (!handlers[type]) handlers[type] = [];
    handlers[type].push(map[type]);
  });
}

// Calls every handler registered for msg.type; a type with none is ignored.
export function dispatchMessage(msg) {
  var list = handlers[msg.type];
  if (!list) return;
  for (var i = 0; i < list.length; i++) {
    list[i](msg);
  }
}
