// activity-rows.js - one row of the Activity tray, drawn from a feed item.
//
// A row is the card the item would be as a banner (notification-card.js draws a
// prompt, a sign-in and an update notice the same on both), then its actions:
// Open, always, when the item has a place; the answer buttons of a prompt and the
// sign-in only when the item's session is the one on screen (a tray acts on its
// own session and opens any other); Restart and Decline for the build offer, which
// belongs to the console. A finished row has an X that clears it for this person
// on every device.

import { sendWs } from './ws-ref.js';
import { relativeTime } from './relative-time.js';
import { rowDismissButton } from './list-panel.js';
import { notificationParts, updateNoticeParts, loginReminderParts } from './notification-card.js';
import { wirePromptBanner } from './prompt-banner.js';
import { routeTo } from './notify-client.js';
import { authLoginFor, startLoginCommand } from './login-command.js';
import { buildOfferNodes, buildConfirmHeld } from './build-offer.js';
import { isPromptItem, isSignInItem, isBuildOfferItem, isUpdateItem, notifOf, routeOf, canOpen, isOwnSession } from './activity-item.js';

// The sign-ins this page started: the row says what to do once the login ends.
// Local to the page: the item itself ends only when the person clears it.
var loginStarted = new Set();
var signInListeners = [];

/**
 * Calls fn when this page starts a sign-in (the row draws what to do next).
 * @returns {function(): void} stops calling fn.
 */
export function onSignInStarted(fn) {
  signInListeners.push(fn);
  return function () { signInListeners = signInListeners.filter(function (l) { return l !== fn; }); };
}

/**
 * Starts the sign-in a "not logged in" item is about: a terminal runs the
 * agent's login command, and the item's row then says to open a new session once
 * the login is done. The banner's button and the row's button are this one.
 * @param {object} item
 */
export function startSignIn(item) {
  var login = authLoginFor(notifOf(item));
  startLoginCommand(login.loginCommand, login.vendor);
  loginStarted.add(item.id);
  signInListeners.slice().forEach(function (fn) { fn(); });
}

/**
 * What decides whether a row is drawn again: a row whose key is still listed is
 * kept as it is, so a button waiting for an answer survives a refresh.
 */
export function rowKeyOf(item) {
  return [item.id, item.updatedAt, item.acked === true ? "acked" : "", isBuildOfferItem(item) && buildConfirmHeld() ? "confirm" : "",
    loginStarted.has(item.id) ? "login" : "", (isPromptItem(item) || isSignInItem(item)) && isOwnSession(item) ? "own" : ""].join("|");
}

function el(doc, tag, className, text) {
  var node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function actionButton(doc, label, onClick, primary) {
  var btn = el(doc, "button", "activity-row-action" + (primary ? " activity-row-action-primary" : ""), label);
  btn.setAttribute("type", "button");
  btn.addEventListener("click", function (e) {
    if (e && e.stopPropagation) e.stopPropagation();
    onClick(btn);
  });
  return btn;
}

function whenLabel(item) {
  if (item.state === "scheduled" && typeof item.dueAt === "number") {
    return "Next " + new Date(item.dueAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  }
  return relativeTime(item.updatedAt);
}

/**
 * @param {object} ctx
 * @param {function(string[]): void} ctx.ack clears these items for this person.
 * @param {function(): void} ctx.close closes the tray (an Open leaves it).
 * @param {Document} [ctx.doc]
 * @returns {function(object): Element} draws a row for an item.
 */
export function createRowRenderer(ctx) {
  var doc = ctx.doc || document;

  function open(item) {
    routeTo(routeOf(item), notifOf(item).type);
    ctx.close();
  }

  // The card as the banner draws it: the icon, the project, the title, the text.
  // A prompt's own answers stay only where the tray may act (its own session).
  function fillCard(row, item) {
    var notif = notifOf(item);
    var parts;
    if (isUpdateItem(item) && item.meta && item.meta.version) parts = updateNoticeParts(item.meta.version, item.id);
    else if (isSignInItem(item) && loginStarted.has(item.id)) parts = loginReminderParts();
    else parts = notificationParts(notif);
    Object.keys(parts.attrs).forEach(function (name) { row.setAttribute(name, parts.attrs[name]); });
    var card = el(doc, "div", "activity-row-card" + (parts.modifier ? " " + parts.modifier : ""));
    card.innerHTML = parts.content;
    row.appendChild(card);
    return parts;
  }

  function dropAnswers(row) {
    var actions = row.querySelector(".notif-banner-actions");
    if (actions && actions.parentNode) actions.parentNode.removeChild(actions);
  }

  function wirePrompt(row, item, parts) {
    var goto = row.querySelector(".notif-banner-goto");
    if (goto && goto.parentNode) goto.parentNode.removeChild(goto);
    if (!isOwnSession(item) || !parts.isPermission) {
      dropAnswers(row);
      return;
    }
    wirePromptBanner(row, { requestId: item.requestId, kind: parts.promptKind, slug: item.slug }, sendWs);
  }

  function wireSignIn(row, item) {
    var started = loginStarted.has(item.id);
    var btn = row.querySelector(started ? ".notif-banner-new-session" : ".notif-banner-auth-login");
    if (!btn) return;
    btn.addEventListener("click", function (e) {
      if (e && e.stopPropagation) e.stopPropagation();
      if (started) {
        loginStarted.delete(item.id);
        sendWs({ type: "new_session" });
        ctx.ack([item.id]);
        return;
      }
      startSignIn(item);
    });
  }

  function wireUpdate(row) {
    var btn = row.querySelector(".notif-banner-update-now");
    if (!btn) return;
    btn.addEventListener("click", function (e) {
      if (e && e.stopPropagation) e.stopPropagation();
      if (sendWs({ type: "update_now" }) === true) {
        btn.textContent = "Updating...";
        btn.disabled = true;
      }
    });
  }

  // Open, and the time the item was told, below the card.
  function addFooter(row, item) {
    var foot = el(doc, "div", "activity-row-foot");
    if (canOpen(item) && !isBuildOfferItem(item)) foot.appendChild(actionButton(doc, "Open", function () { open(item); }, false));
    foot.appendChild(el(doc, "span", "activity-row-time", whenLabel(item)));
    row.appendChild(foot);
  }

  return function renderRow(item) {
    var row = doc.createElement("div");
    row.className = "list-panel-row activity-row";
    row.setAttribute("data-activity-id", item.id);
    row.setAttribute("data-activity-state", item.state);
    row.setAttribute("data-acked", item.acked === true ? "true" : "false");
    var parts = fillCard(row, item);

    if (isBuildOfferItem(item)) {
      buildOfferNodes(item).forEach(function (node) { row.appendChild(node); });
    } else if (isPromptItem(item)) {
      wirePrompt(row, item, parts);
    } else if (isSignInItem(item)) {
      // As a prompt's answers: only the session on screen is acted on from here;
      // another session's row keeps Open alone.
      if (isOwnSession(item)) wireSignIn(row, item);
      else dropAnswers(row);
    } else if (isUpdateItem(item)) {
      wireUpdate(row);
    }
    if (!isBuildOfferItem(item)) addFooter(row, item);

    if (canOpen(item) && !isBuildOfferItem(item)) {
      row.addEventListener("click", function () { open(item); });
    }
    // A finished item, or a sign-in the person has dealt with elsewhere, is put
    // away with the X; a prompt and the offer end by being answered.
    var clearable = (item.state !== "waiting" && item.state !== "running" && item.state !== "scheduled") || isSignInItem(item);
    if (clearable && item.acked !== true) {
      row.appendChild(rowDismissButton({
        doc: doc, label: "Clear this item", className: "activity-row-clear",
        onClick: function () { loginStarted.delete(item.id); ctx.ack([item.id]); },
      }));
    }
    return row;
  };
}
