"use strict";
// Preload for a test daemon that runs in os-users mode (node --require): new
// projects go into the test's own folder, never into the system one.

var projectsDir = require("../../lib/projects-dir");
var osUsers = require("../../lib/os-users");

var dir = process.env.CLAGENTIC_CONSOLE_TEST_PROJECTS;
if (!dir) throw new Error("CLAGENTIC_CONSOLE_TEST_PROJECTS names no folder");

projectsDir.resolveProjectsDir = function () { return { dir: dir, source: "config", legacy: false }; };
osUsers.ensureProjectsDir = function () {};
