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

/**
 * Takes the feed out. Everything that matters is done on return: it is no longer
 * the installed one and its pending delivery is dropped (feed.stop does both
 * before it returns). What stop's promise waits for is a write the feed's
 * in-memory stores here do not make, so there is nothing for a caller to await,
 * and a caller that forgets to cannot overlap the next test's feed.
 */
function removeFeed(feed) {
  activityFeed.uninstall(feed);
  feed.stop();
}

module.exports = { installFeed: installFeed, removeFeed: removeFeed };
