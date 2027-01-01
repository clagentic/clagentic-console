// agent-features-settings.js — the "Agent features" card of the two Settings,
// Model pages. One row for each optional feature an agent declares (the
// registry message), with what is saved (saved_defaults). Every open page
// redraws when either changes; nothing is marked before the server says so.

import { store } from './store.js';

var SCOPES = {
  server: { message: "set_server_default_agent_feature", label: "Server default" },
  project: { message: "set_project_default_agent_feature", label: "This project" },
};

// The drawn pages: element id prefix -> { level, sendMsg }.
var drawn = new Map();
var subscribed = false;

function featureRows() {
  var rows = [];
  (store.get('vendorRegistry') || []).forEach(function (vendor) {
    (vendor.optionalFeatures || []).forEach(function (feature) {
      rows.push({ agent: vendor.id, feature: feature });
    });
  });
  return rows;
}

function savedChoice(level, row) {
  var saved = store.get('savedDefaults') || {};
  var ofAgent = ((saved[level] || {}).agentFeatures || {})[row.agent] || {};
  var value = ofAgent[row.feature.id];
  return typeof value === "boolean" ? value : null;
}

// The choices of a row: [value, words], and the one that holds.
function choicesFor(level, row) {
  var own = savedChoice(level, row);
  var server = savedChoice("server", row);
  var followed = server === null ? row.feature.defaultOn : server;
  var choices = [[true, "On"], [false, "Off"]];
  if (level === "server") return { choices: choices, current: followed };
  choices.unshift([null, "As the server (" + (followed ? "on" : "off") + ")"]);
  return { choices: choices, current: own };
}

function element(tag, className, text) {
  var el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

function featureRow(prefix, page, row) {
  var id = prefix + "-agent-feature-" + row.agent + "-" + row.feature.id;
  var box = element("div", "agent-feature");
  var name = element("div", "settings-label", row.feature.label);
  name.id = id;
  box.appendChild(name);
  box.appendChild(element("div", "settings-hint", row.feature.description));
  box.appendChild(element("div", "config-scope-label", SCOPES[page.level].label));
  var group = element("div", "settings-btn-group agent-feature-choices");
  group.setAttribute("role", "group");
  group.setAttribute("aria-labelledby", id);
  var state = choicesFor(page.level, row);
  state.choices.forEach(function (choice) {
    var on = choice[0] === state.current;
    var btn = element("button", "settings-btn-option" + (on ? " active" : ""), choice[1]);
    btn.type = "button";
    btn.setAttribute("aria-pressed", String(on));
    btn.dataset.choice = id + "=" + choice[0];
    btn.addEventListener("click", function () {
      page.sendMsg(SCOPES[page.level].message, { agent: row.agent, feature: row.feature.id, value: choice[0] });
    });
    group.appendChild(btn);
  });
  box.appendChild(group);
  return box;
}

function draw(page, prefix) {
  var card = document.getElementById(prefix + "-agent-features");
  if (!card) return;
  // A redraw must not take a keyboard user off the button they pressed.
  var focused = document.activeElement && card.contains(document.activeElement) ? document.activeElement.dataset.choice : null;
  var rows = featureRows();
  card.textContent = "";
  card.style.display = rows.length ? "" : "none";
  if (!rows.length) return;
  var field = element("div", "settings-field");
  field.appendChild(element("div", "settings-label", "Agent features"));
  rows.forEach(function (row) { field.appendChild(featureRow(prefix, page, row)); });
  field.appendChild(element("div", "settings-hint", "Holds from the next start of an agent. What your own Claude settings or your organization turn off stays off."));
  card.appendChild(field);
  if (focused) {
    var again = Array.prototype.filter.call(card.querySelectorAll("button"), function (b) { return b.dataset.choice === focused; })[0];
    if (again) again.focus();
  }
}

/**
 * Draws the card into `${prefix}-agent-features` and keeps it current.
 * @param {"ss"|"ps"} prefix
 * @param {"server"|"project"} level
 * @param {function(string, object)} sendMsg
 */
export function renderAgentFeatures(prefix, level, sendMsg) {
  var page = { level: level, sendMsg: sendMsg };
  drawn.set(prefix, page);
  if (!subscribed) {
    subscribed = true;
    store.subscribe(['savedDefaults', 'vendorRegistry'], function () { drawn.forEach(draw); });
  }
  draw(page, prefix);
}
