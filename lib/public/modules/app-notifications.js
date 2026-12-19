// app-notifications.js - the prompt banners: the one surface that interrupts.
//
// A permission request, a question, a request for input and a "not logged in"
// notice raise a banner in the toast stack when they arrive, and it stays until
// the prompt is answered (the feed withdraws its item) or the person closes it.
// Everything else (a finished turn, a loop's end, a message, an update, a build
// offer) is quiet: it is a row in the Activity tray, never a card here.
//
// The banners are drawn from the activity feed (activity-feed-store.js) and from
// nothing else. Closing a banner closes it on this page only: the prompt is still
// waiting, and its row in the tray stays until it is answered.

import { getWs } from './ws-ref.js';
import { wirePromptBanner, restoreUnconfirmedBanners } from './prompt-banner.js';
import { isSurfaceWanted, shouldChimeForNotification } from './notification-prefs.js';
import { playDoneSound, isNotifSoundEnabled } from './notifications.js';
import { initNotifyClient, noteFeedState, routeTo, takePendingSession, takePendingPlace, registerPlace } from './notify-client.js';
import { showOverlay } from './overlay.js';
import { getStack, removeFromStack } from './overlay-stack.js';
import { refreshIcons } from './icons.js';
import { notificationParts } from './notification-card.js';
import { subscribe } from './activity-feed-store.js';
import { openActivityTray, trayElement } from './activity-tray.js';
import { startSignIn } from './activity-rows.js';
import { isBannerItem, isPromptItem, isOwnSession, notifOf, routeOf } from './activity-item.js';

var BANNER_GROUP = "notifications";
var BUILD_OFFER_TYPE = "build_update_offer";

// The stack the banners sit in, beside the toasts.
var bannerContainer = null;
// The banner on screen for each item, by item id.
var shown = new Map();
// The items whose banner this person closed here: it does not come back for the
// same item. A new prompt is a new item.
var closedHere = new Set();
var unsubscribeFeed = null;

export function initAppNotifications() {
  // A second init starts over: one listener, no memory of the earlier page.
  if (unsubscribeFeed) unsubscribeFeed();
  // The banners of the earlier init leave with its memory: left in the stack,
  // one whose prompt ends would never be removed and the next snapshot would
  // draw it again.
  Array.from(shown.values()).forEach(removeBanner);
  shown = new Map();
  closedHere = new Set();
  bannerContainer = getStack();
  initNotifyClient();
  // A tap on a console notice's push (the build-update offer) opens the tray,
  // where its action lives.
  registerPlace(BUILD_OFFER_TYPE, openActivityTray);
  unsubscribeFeed = subscribe(onFeedEvent);
}

// ========================================================
// The feed's events
// ========================================================

function onFeedEvent(event) {
  var live = new Set(event.items.filter(isBannerItem).map(function (item) { return item.id; }));
  // A banner whose prompt ended (answered, cancelled, the daemon restarted) goes.
  Array.from(shown.keys()).forEach(function (id) {
    if (!live.has(id)) removeBanner(shown.get(id));
  });
  closedHere.forEach(function (id) { if (!live.has(id)) closedHere.delete(id); });
  event.added.forEach(arrived);
  noteFeedState(event.items);
  if (event.kind === "snapshot") onConnected();
}

// What a connect starts: a route waiting on the connection (a project switch, a
// deep link) opens its session now that this project's socket is up. A cold-start
// tap on a system notice names its type: open that place.
function onConnected() {
  var ws = getWs();
  var pendingPlace = takePendingPlace();
  if (pendingPlace) routeTo({ slug: null, sessionId: null }, pendingPlace);
  if (ws && ws.readyState === 1) {
    var pendingId = takePendingSession();
    if (pendingId !== null) ws.send(JSON.stringify({ type: "switch_session", id: pendingId }));
  }
}

// A new item. Only a prompt or a sign-in interrupts; the user's per-type choices
// (lib/notification-prefs.js) still apply: a muted type is in the tray all the
// same, only the banner and the sound are skipped. A sound plays only while the
// page is hidden, like the finished turn's own chime.
function arrived(item) {
  if (item.acked === true) return;
  // A prompt of the session on screen is answered on its own card.
  var onScreen = isPromptItem(item) && isOwnSession(item);
  if (isBannerItem(item) && !onScreen && !closedHere.has(item.id) && isSurfaceWanted("banner", item.category)) showBanner(item);
  if (!onScreen && shouldChimeForNotification(notifOf(item), isNotifSoundEnabled())) playDoneSound();
}

// ========================================================
// Banner (arrival card in the toast stack)
// ========================================================

function showBanner(item) {
  if (!bannerContainer || shown.has(item.id)) return;
  var parts = notificationParts(notifOf(item));
  var banner = showOverlay({
    kind: "banner",
    group: BANNER_GROUP,
    className: "notif-banner" + (parts.modifier ? " " + parts.modifier : ""),
    // A prompt waits for the person, so the stack never drops it for room.
    attrs: Object.assign({ "data-overlay-prompt": "true" }, parts.attrs),
    content: parts.content,
    closeLabel: "Dismiss notification",
    // Stays until the prompt is answered or the person closes it.
    timeout: null,
    onDismiss: function () { closedHere.add(item.id); },
    onRemove: function () { shown.delete(item.id); },
  }).el;
  shown.set(item.id, banner);
  refreshIcons();
  wireBanner(banner, item, parts);
}

function removeBanner(banner) {
  removeFromStack(banner);
}

// The card's actions. A click on its body opens the session; the prompt's answers
// stay on the card (locked while the answer is sent, see prompt-banner.js).
function wireBanner(banner, item, parts) {
  function leave() {
    closedHere.add(item.id);
    removeBanner(banner);
  }
  if (parts.isAuthRequired) {
    var loginBtn = banner.querySelector(".notif-banner-auth-login");
    if (loginBtn) {
      loginBtn.addEventListener("click", function (e) {
        e.stopPropagation();
        leave();
        startSignIn(item);
      });
    }
    return;
  }
  banner.addEventListener("click", function () {
    leave();
    routeTo(routeOf(item), notifOf(item).type);
  });
  if (parts.isPermission) {
    wirePromptBanner(banner, { requestId: item.requestId, kind: parts.promptKind, slug: item.slug }, sendWs);
    var gotoBtn = banner.querySelector(".notif-banner-goto");
    if (gotoBtn) {
      gotoBtn.addEventListener("click", function (e) {
        e.stopPropagation();
        leave();
        routeTo(routeOf(item), notifOf(item).type);
      });
    }
  }
}

// Returns true when msg was handed to the socket.
function sendWs(msg) {
  var ws = getWs();
  if (!ws || ws.readyState !== 1) return false;
  ws.send(JSON.stringify(msg));
  return true;
}

/** The connection is gone: banners and rows awaiting a confirmation can be answered again. */
export function restoreUnconfirmedPromptBanners(message) {
  restoreUnconfirmedBanners(bannerContainer, message);
  restoreUnconfirmedBanners(trayElement(), message);
}
