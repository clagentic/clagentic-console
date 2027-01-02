"use strict";
// Makes the GitHub release page that a release left out, for a tag that is
// already pushed and a version npm already has. It makes no tag and publishes
// nothing to npm. The page comes from the release plugin's own publish step, so
// it reads the same as one made by a release.

var fs = require("fs");
var path = require("path");
var { execFileSync } = require("child_process");

var root = path.join(__dirname, "..", "..");
var config = require(path.join(root, "release.config.js"));
var packageName = require(path.join(root, "package.json")).name;

var TAG_FORM = /^v?(\d+\.\d+\.\d+(-beta\.\d+)?)$/;

function checkRelease(input, env, cwd) {
  var text = (input || "").trim();
  if (!text) throw new Error("No tag given. Put the tag of the release in the second field, for instance v1.2.3.");
  var match = TAG_FORM.exec(text);
  if (!match) throw new Error("'" + text + "' is not a release tag. Give vX.Y.Z or vX.Y.Z-beta.N.");
  var version = match[1];
  var tag = "v" + version;
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", "refs/tags/" + tag], { cwd: cwd, env: env, stdio: "ignore" });
  } catch (error) {
    throw new Error("There is no tag " + tag + ". Check the name; finish only completes a release whose tag is pushed.");
  }
  // An older stable page would be made as the latest one.
  if (!match[2]) {
    var tags = execFileSync("git", ["tag", "--list", "v*", "--sort=-v:refname"], { cwd: cwd, env: env, encoding: "utf8" });
    var newest = tags.split("\n").find(function (name) { return /^v\d+\.\d+\.\d+$/.test(name); });
    if (newest !== tag) {
      throw new Error("Finish only finishes the newest stable release, which is " + newest + ". Make the page of " + tag + " by hand.");
    }
  }
  var shown = "";
  var said = "";
  try {
    shown = execFileSync("npm", ["view", packageName + "@" + version, "version"], { cwd: cwd, env: env, encoding: "utf8", stdio: "pipe" }).trim();
  } catch (error) {
    said = " npm said: " + String(error.stderr || error.message).split("\n")[0];
  }
  if (shown !== version) {
    throw new Error("npm does not show " + packageName + "@" + version + ". Processing a new version can take a quarter " +
      "of an hour: start finish again later. If it still does not show, the package was not published." + said);
  }
  return { version: version, tag: tag };
}

async function pageExists(tag, env) {
  var repo = /github\.com\/(.+?)(\.git)?$/.exec(config.repositoryUrl)[1];
  var api = env.GITHUB_API_URL || "https://api.github.com";
  var answer = await fetch(api + "/repos/" + repo + "/releases/tags/" + tag, {
    headers: { authorization: "Bearer " + env.GITHUB_TOKEN, accept: "application/vnd.github+json" }
  });
  if (answer.ok) return true;
  if (answer.status === 404) return false;
  throw new Error("GitHub answered " + answer.status + " when asked for the release page of " + tag + ".");
}

async function finish(input, env, cwd) {
  var release = checkRelease(input, env, cwd);
  // Said before the page is tried: the version files follow even if the page fails.
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, "tag=" + release.tag + "\n");
  if (await pageExists(release.tag, env)) {
    console.log("The release page of " + release.tag + " is there already: nothing to do.");
    return;
  }
  // The two branches of release.config.js, as semantic-release hands them to a plugin.
  var branch = release.version.includes("-")
    ? { name: "main", type: "prerelease", prerelease: "beta", channel: "beta" }
    : { name: "release", type: "release", main: true };
  var options = config.plugins.find(function (entry) { return entry[0] === "@semantic-release/github"; })[1];
  var github = await import("@semantic-release/github");
  await github.publish(Object.assign({}, options), {
    cwd: cwd,
    env: env,
    options: { repositoryUrl: config.repositoryUrl },
    branch: branch,
    nextRelease: { version: release.version, gitTag: release.tag, name: release.tag, channel: branch.channel || null },
    logger: { log: console.log, warn: console.warn, error: console.error }
  });
}

module.exports = { finish: finish };

if (require.main === module) {
  finish(process.env.FINISH_TAG, process.env, process.cwd()).catch(function (error) {
    console.log("::error::" + error.message);
    process.exitCode = 1;
  });
}
