// session-actor.js - who is acting in the session on screen, from the identity
// it was started with: the agent in the header, the whole chain in the session
// info list. The server sends it in session_identity to pages that may open the
// session. It says who states the identity and at what grade, and no more.

import { createAgentAvatar } from './agent-avatar.js';

var AVATAR_SIZE = 16;
var actor = null;

function agentName(subject) {
  return typeof subject === "string" && subject.indexOf("agent:") === 0 ? subject.slice("agent:".length) : "";
}

// The header shows an agent only: a runtime or a person acting is no agent.
function drawHeader() {
  var el = document.getElementById("header-actor");
  if (!el) return;
  var name = actor ? agentName(actor.actor) : "";
  el.textContent = "";
  el.classList.toggle("hidden", !name);
  if (!name) {
    el.removeAttribute("aria-label");
    el.removeAttribute("title");
    return;
  }
  // The name stays the accessible name where only the avatar is drawn.
  el.setAttribute("aria-label", "Acting agent: " + name);
  el.setAttribute("title", name);
  el.appendChild(createAgentAvatar(name, AVATAR_SIZE, "header-actor-avatar"));
  var text = document.createElement("span");
  text.className = "header-actor-name";
  text.textContent = name;
  el.appendChild(text);
}

/** @param {?object} next - null takes the shown actor away. */
export function setSessionActor(next) {
  actor = next || null;
  drawHeader();
}

/** The rows the session info list adds. */
export function sessionActorRows() {
  if (!actor) return [];
  var isAgent = !!agentName(actor.actor);
  var isRuntime = actor.actor.indexOf("runtime:") === 0;
  var rows = [{ label: isAgent ? "Acting agent" : isRuntime ? "Acting runtime" : "Acting", value: actor.actor }];
  if (actor.onBehalfOf) rows.push({ label: "For", value: actor.onBehalfOf });
  var via = actor.via.join(", ") + (actor.cut ? (actor.via.length ? ", " : "") + "and earlier actors not shown" : "");
  if (via) rows.push({ label: "Earlier actors", value: via });
  rows.push({ label: "Started by", value: actor.origin });
  rows.push({ label: "Identity stated by", value: actor.provider + ", grade " + actor.grade });
  return rows;
}
