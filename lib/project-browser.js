"use strict";

// project-browser.js - whose browser is whose. A connection reports what its
// browser has (tabs, extension id, tool servers); that is kept for the
// connection and its person and goes when the connection closes. Every use of a
// browser asks here, at the time of the use, which browser a session or a
// connection has, if any.
//
// A person's browser is the one of their connections that reported its tabs
// last and is still open (a connection that reported only tool servers counts
// when no other does). On a console that is not multi-user every connection and
// every session is the one person's.

var { ownValue, putOwn } = require("./prompt-kinds/codecs");

var EVERYONE = "*";
// The form of a Chrome extension id, also of one loaded unpacked.
var EXTENSION_ID_RE = /^[a-p]{32}$/;

/**
 * @param {object} deps
 * @param {function(): boolean} deps.isMultiUser
 * @param {function(): Array<{id: string}>} deps.getAllUsers
 * @param {function()} [deps.onChange]  a person's browser is another one, or gone
 */
function createProjectBrowser(deps) {
  var reports = new Map(); // ws -> report
  var order = 0;

  function onChange() {
    if (deps.onChange) deps.onChange();
  }

  function soleUser() {
    var all = deps.getAllUsers();
    return all.length === 1 ? all[0].id : null;
  }

  function severalPeople() {
    return deps.isMultiUser() && deps.getAllUsers().length > 1;
  }

  // The person a connection acts as, or null for nobody.
  function personOfConnection(ws) {
    if (!deps.isMultiUser()) return EVERYONE;
    return (ws && ws._clagenticUser && ws._clagenticUser.id) || null;
  }

  // The person whose browser a session may use: its owner. A session without
  // one has a person only where there is no doubt who is meant.
  function personOfSession(session) {
    if (!session) return null;
    if (!deps.isMultiUser()) return EVERYONE;
    return session.ownerId || soleUser();
  }

  // Reads only: a report of a connection that is closing is passed over, and
  // goes when drop() is told of the close, which announces it.
  function of(person) {
    if (!person) return null;
    var best = null;
    reports.forEach(function (report, ws) {
      if (ws.readyState !== 1) return;
      if (personOfConnection(ws) !== person) return;
      if (!best || (report.tabsAt - best.tabsAt || report.serversAt - best.serversAt) > 0) best = report;
    });
    return best;
  }

  function reportOf(ws) {
    var report = reports.get(ws);
    if (!report) {
      // A report made through another project's connection has no close here;
      // it goes when the next one comes.
      reports.forEach(function (_, other) {
        if (other.readyState === 3) reports.delete(other);
      });
      report = {
        ws: ws,
        tabs: Object.create(null), tabsAt: 0,
        extensionId: null,
        servers: Object.create(null), serversAt: 0,
        hostConnected: false,
      };
      reports.set(ws, report);
    }
    return report;
  }

  // The tab list replaces the connection's last one. Its keys are tab ids a
  // client reports, so it is a prototype-less map of entries with a numeric id.
  function reportTabs(ws, tabs, reportedId) {
    var extensionId = typeof reportedId === "string" && EXTENSION_ID_RE.test(reportedId) ? reportedId : null;
    var before = of(personOfConnection(ws));
    var report = reportOf(ws);
    var list = Object.create(null);
    (Array.isArray(tabs) ? tabs : []).forEach(function (tab) {
      if (!tab || typeof tab !== "object" || typeof tab.id !== "number" || !isFinite(tab.id)) return;
      putOwn(list, String(tab.id), tab);
    });
    report.tabs = list;
    report.tabsAt = ++order;
    var renamed = !!extensionId && extensionId !== report.extensionId;
    if (extensionId) report.extensionId = extensionId;
    if (renamed || of(personOfConnection(ws)) !== before) onChange();
  }

  // `servers` is a prototype-less map of name -> server.
  function reportServers(ws, servers, hostConnected) {
    var report = reportOf(ws);
    report.servers = servers;
    report.hostConnected = !!hostConnected;
    report.serversAt = ++order;
    onChange();
  }

  function drop(ws) {
    if (reports.delete(ws)) onChange();
  }

  return {
    reportTabs: reportTabs,
    reportServers: reportServers,
    drop: drop,
    severalPeople: severalPeople,
    personOfConnection: personOfConnection,
    personOfSession: personOfSession,
    forConnection: function (ws) { return of(personOfConnection(ws)); },
    forSession: function (session) { return of(personOfSession(session)); },
    // Whether the browser can be worked in, not only asked for its servers.
    hasTabs: function (report) { return !!report && report.tabsAt > 0; },
    tab: function (report, tabId) { return (report && ownValue(report.tabs, String(tabId))) || null; },
  };
}

module.exports = { createProjectBrowser: createProjectBrowser };
