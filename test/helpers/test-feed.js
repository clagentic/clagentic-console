"use strict";
// Test helper, not a test file: an activity feed over in-memory stores, installed
// as the one the host files reach (lib/activity-feed). `installFeed()` returns the
// feed; `removeFeed(feed)` takes it out again.

var os = require("os");
var path = require("path");
var activityFeed = require("../../lib/activity-feed");

var seq = 0;

/**
 * @param {object} [overrides] createActivityFeed deps (a connection list, a
 *   project access answer, a clock) that replace the defaults.
 */
function installFeed(overrides) {
  seq += 1;
  var stem = path.join(os.tmpdir(), "test-feed-" + process.pid + "-" + seq);
  var feed = activityFeed.createActivityFeed(Object.assign({
    forEachConnection: function () {},
    projectAccess: { canAccess: function () { return true; } },
    isMultiUser: function () { return false; },
    itemsFile: stem + "-items.json",
    acksFile: stem + "-acks.json",
    persistItems: function () { return Promise.resolve(); },
    persistAcks: function () { return Promise.resolve(); },
  }, overrides || {}));
  activityFeed.install(feed);
  return feed;
}

function removeFeed(feed) {
  activityFeed.uninstall(feed);
  return feed.stop();
}

module.exports = { installFeed: installFeed, removeFeed: removeFeed };
