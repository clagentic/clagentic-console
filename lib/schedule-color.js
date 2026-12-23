// The colour of a schedule: # and 3, 4, 6 or 8 hex digits.
//
// lib/public/modules/schedule-color.js is the page's copy of this function.

var HEX_COLOR_RE = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

// The value when it is such a colour, else null: no colour.
function scheduleColor(value) {
  return typeof value === "string" && HEX_COLOR_RE.test(value) ? value : null;
}

module.exports = { scheduleColor: scheduleColor };
