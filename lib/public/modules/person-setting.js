// person-setting.js - an on/off setting of the person that decides what others
// see. The page shows what the server holds: a press only sends, and the server's
// message to the person's pages changes the value. The browser keeps it under
// `key` ("on"/"off") for before the profile is there, and is asked for its own
// choice only until a value of the server has been applied once.

import { createSerializedSaver } from "./serialized-save.js";
import { loadProfilePreference } from "./preference-sync.js";
import { store } from "./store.js";

var byName = Object.create(null);

export function handlePersonSettingMessage(msg) {
  var setting = byName[msg.name];
  if (setting && typeof msg.value === "boolean") setting.apply(msg.value);
}

// For every new connection: a message may have been missed.
export function reloadPersonSettings() {
  Object.keys(byName).forEach(function (name) { byName[name].load(); });
}

// Storage a browser refuses reads as empty.
function read(key) {
  try { return localStorage.getItem(key); } catch (e) { return null; }
}
function write(key, text) {
  try {
    if (text === null) localStorage.removeItem(key);
    else localStorage.setItem(key, text);
  } catch (e) {}
}

export function createPersonSetting(opts) {
  var visitedKey = opts.key + "-first-visit-done";
  var listeners = [];
  var current = read(opts.key) !== "off";
  var save = createSerializedSaver(opts.url, opts.name);
  var lineDue = false; // said once, when "off" holds: a save may still fail

  function repaint() { listeners.forEach(function (fn) { fn(current); }); }
  function show(on) {
    if (on !== current) { current = on; repaint(); }
  }
  function apply(on) {
    write(opts.key, on ? "on" : "off");
    write(visitedKey, "1");
    show(on);
    if (lineDue && !on) { lineDue = false; if (opts.onSafeWins) opts.onSafeWins(); }
  }

  // `server` is null for a person who never chose.
  function reconcile(server) {
    if (read(visitedKey) !== null) {
      if (server !== null) return apply(server);
      write(opts.key, null);
      return show(true);
    }
    var kept = read(opts.key);
    var mine = kept === "on" ? true : kept === "off" ? false : undefined;
    lineDue = mine !== undefined && server !== null && mine !== server;
    if (server === null) return mine === undefined ? undefined : save(mine);
    // "off" wins: this browser's stays until the server has it.
    if (mine === false && server) save(false);
    else apply(server);
  }

  var setting = {
    value: function () { return current; },
    connected: function () { return !!store.get("connected"); },
    // Called with the value when it or the connection changes.
    onChange: function (fn) { listeners.push(fn); },
    set: function (on) { if (setting.connected()) save(on); },
    apply: apply,
    load: function () {
      return loadProfilePreference(opts.name, function (profile) {
        var server = profile[opts.name];
        if (server === null || typeof server === "boolean") reconcile(server);
      });
    },
  };
  store.subscribe(["connected"], repaint);
  byName[opts.name] = setting;
  return setting;
}
