// activity-indicator.js - how many things need the person, on the buttons that
// lead to Activity: the header's button, the phone's More button and the row for
// Activity in More. It reads the feed and nothing else, so it says the same on
// every device and after every reload.

import { subscribe, activityItems, needsCount } from './activity-feed-store.js';
import { setCountBadge } from './count-badge.js';

/**
 * Puts the count on one button: its badge, and the number in its name.
 * @param {?Element} button
 * @param {string} plainName the button's name while nothing needs the person.
 */
export function showNeedsCount(button, plainName) {
  if (!button) return;
  var n = needsCount(activityItems());
  var name = n > 0 ? plainName + ", " + n + (n === 1 ? " item needs you" : " items need you") : plainName;
  setCountBadge(button.querySelector(".count-badge"), n, "error");
  button.setAttribute("aria-label", name);
}

/**
 * @param {Document} [doc]
 * @returns {{button: ?Element, update: function(): void}}
 */
export function initActivityIndicator(doc) {
  var d = doc || document;
  var button = d.getElementById("activity-btn");

  function update() {
    showNeedsCount(button, "Activity");
    if (button) button.setAttribute("title", button.getAttribute("aria-label"));
    showNeedsCount(d.getElementById("mob-tab-more"), "More");
    // Only while the More sheet is open.
    showNeedsCount(d.getElementById("mobile-more-activity"), "Activity");
  }

  var stop = subscribe(update);
  update();
  return { button: button, update: update, stop: stop };
}
