// count-badge.js - the one count badge on a header or bottom-bar button.
//
// Place, size, font and shape are the .count-badge style block's (css/menus.css);
// a use chooses the tone and nothing else. The badge is hidden from screen
// readers: the button it sits on says the number in its own name.

var MAX_SHOWN = 99;
var TONES = ["neutral", "warning", "error", "success"];

/**
 * @param {?Element} el the badge element.
 * @param {number} count shown as it is up to 99, "99+" above; nothing at zero.
 * @param {"neutral"|"warning"|"error"|"success"} [tone] neutral when absent.
 */
export function setCountBadge(el, count, tone) {
  if (!el) return;
  var chosen = tone || "neutral";
  el.classList.add("count-badge");
  TONES.forEach(function (name) { el.classList.toggle("count-badge-" + name, name === chosen); });
  el.classList.toggle("hidden", !(count > 0));
  el.setAttribute("aria-hidden", "true");
  el.textContent = count > MAX_SHOWN ? MAX_SHOWN + "+" : String(count);
}
