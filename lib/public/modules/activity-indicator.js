// activity-indicator.js - the header's Activity button: how many things need the
// person, and a red dot while any do. Pressing it opens the tray
// (activity-tray.js). It reads the feed and nothing else, so it says the same on
// every device and after every reload.

import { subscribe, activityItems, needsCount } from './activity-feed-store.js';

var MAX_SHOWN = 99;

/**
 * @param {Document} [doc]
 * @returns {{button: ?Element, update: function(): void}}
 */
export function initActivityIndicator(doc) {
  var d = doc || document;
  var button = d.getElementById("activity-btn");
  var countEl = d.getElementById("activity-count");
  var dotEl = d.getElementById("activity-dot");

  function update() {
    var n = needsCount(activityItems());
    if (countEl) {
      countEl.textContent = n > MAX_SHOWN ? MAX_SHOWN + "+" : String(n);
      if (n > 0) countEl.classList.remove("hidden"); else countEl.classList.add("hidden");
    }
    if (dotEl) {
      if (n > 0) dotEl.classList.remove("hidden"); else dotEl.classList.add("hidden");
    }
    if (button) {
      var label = n > 0 ? "Activity, " + n + (n === 1 ? " item needs you" : " items need you") : "Activity";
      button.setAttribute("aria-label", label);
      button.setAttribute("title", label);
    }
  }

  var stop = subscribe(update);
  update();
  return { button: button, update: update, stop: stop };
}
