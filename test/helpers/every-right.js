"use strict";

// What lib/rights.js answers where everybody may do everything, for a module
// built without a server. A connection with a user record and no rights to ask
// is refused.
module.exports = {
  ask: function () { return { may: "yes" }; },
  turnRefusal: function () { return null; },
  scheduleRefusal: function () { return null; },
  scheduleLosses: function () { return function () { return null; }; },
  overLoop: function () { return "yes"; },
  readsSession: function () { return true; },
  authorRefusal: function () { return null; },
  mayChangeScheduled: function () { return true; },
};
