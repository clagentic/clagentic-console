// The record of whose browser is whose, for tests that drive one module by
// hand. With no people named it is a console with one person, whose every
// connection and session is SESSION's person.

"use strict";

var { createProjectBrowser } = require("../../lib/project-browser");

var SESSION = {};

function aBrowser(people) {
  var users = (people || []).map(function (id) { return { id: id }; });
  return createProjectBrowser({
    isMultiUser: function () { return users.length > 0; },
    getAllUsers: function () { return users; },
  });
}

module.exports = { aBrowser: aBrowser, SESSION: SESSION };
