// release-config-channel-aware-lr-8a08.test.js
//
// A beta is not "released": at a beta the release tool must neither comment on
// nor label any pull request or issue, and a stable release must do both.
//
// The gate is `successCommentCondition`, which @semantic-release/github renders
// itself. So this runs the plugin's own success step with the options from
// release.config.js and a stand-in for GitHub that records every write; a copy
// of the rendering here could disagree with the plugin and still pass.

var test = require("node:test");
var assert = require("node:assert");
var path = require("path");

var config = require(path.join("..", "release.config.js"));

function findGithubPluginConfig(cfg) {
  var match = cfg.plugins.find(function (entry) {
    return Array.isArray(entry) && entry[0] === "@semantic-release/github";
  });
  assert.ok(match, "expected @semantic-release/github plugin entry to be present");
  return match[1];
}

var SHA = "0123456789abcdef0123456789abcdef01234567";
var PULL_REQUEST = 2;
var ISSUE = 1;

// One merged pull request that closes one issue. Anything the plugin asks for
// that is not answered here throws, so a changed plugin cannot pass silently.
function gitHubStandIn(version, writes) {
  return class {
    async request(route, params) {
      if (route === "GET /repos/{owner}/{repo}") {
        return {
          data: {
            full_name: "owner/repo",
            clone_url: "https://github.com/owner/repo.git",
            permissions: { push: true }
          }
        };
      }
      if (route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments") {
        var named = params.body.includes(version) ? "with" : "without";
        writes.push("comment #" + params.issue_number + " " + named + " the version");
        return { data: { html_url: "" } };
      }
      if (route === "POST /repos/{owner}/{repo}/issues/{issue_number}/labels") {
        writes.push("label #" + params.issue_number + " " + params.data.join(","));
        return { data: {} };
      }
      writes.push(route);
      throw new Error("unexpected request: " + route);
    }

    async paginate() {
      return [{ sha: SHA }];
    }

    async graphql(query) {
      if (query.includes("query getAssociatedPRs(")) {
        var node = { __typename: "PullRequest", number: PULL_REQUEST, body: "Closes #" + ISSUE };
        return { repository: { commit: { associatedPullRequests: { pageInfo: {}, nodes: [node] } } } };
      }
      if (query.includes("query getRelatedIssues(")) {
        return { repository: { issue: { __typename: "Issue", number: ISSUE, body: "" } } };
      }
      if (query.includes("query getSRIssues(")) {
        return { repository: { issues: { nodes: [] } } };
      }
      throw new Error("unexpected query: " + query);
    }
  };
}

var released = [
  "comment #" + ISSUE + " with the version",
  "comment #" + PULL_REQUEST + " with the version",
  "label #" + ISSUE + " status/released",
  "label #" + PULL_REQUEST + " status/released"
];

[
  { name: "a beta", nextRelease: { version: "1.6.0-beta.3", channel: "beta" }, writes: [] },
  { name: "a stable release with no channel", nextRelease: { version: "1.6.0" }, writes: released },
  { name: "a stable release with a null channel", nextRelease: { version: "1.6.0", channel: null }, writes: released }
].forEach(function (row) {
  test("success step writes for " + row.name, async function () {
    var plugin = await import("@semantic-release/github");
    var writes = [];
    var log = function () {};
    var context = {
      env: { GITHUB_TOKEN: "stand-in" },
      options: { repositoryUrl: "https://github.com/owner/repo.git" },
      commits: [{ hash: SHA, message: "fix: something" }],
      nextRelease: row.nextRelease,
      releases: [],
      logger: { log: log, warn: log, error: log }
    };

    await plugin.success(Object.assign({}, findGithubPluginConfig(config)), context, {
      Octokit: gitHubStandIn(row.nextRelease.version, writes)
    });

    assert.deepStrictEqual(writes.sort(), row.writes);
  });
});

test("releasedLabels uses the shared status/released vocabulary (not the old colon form)", function () {
  var githubConfig = findGithubPluginConfig(config);
  assert.deepStrictEqual(githubConfig.releasedLabels, ["status/released"]);
});

test("successComment wording does not reference the deprecated channel-suffixed phrasing", function () {
  var githubConfig = findGithubPluginConfig(config);
  assert.ok(
    !/\(\$\{nextRelease\.channel/.test(githubConfig.successComment),
    "successComment should no longer branch its wording on nextRelease.channel — the condition gate handles that now"
  );
});

test("branches: main stays a beta prerelease channel, release stays the stable channel", function () {
  var mainBranch = config.branches.find(function (b) {
    return b.name === "main";
  });
  var releaseBranch = config.branches.find(function (b) {
    return b === "release" || b.name === "release";
  });
  assert.strictEqual(mainBranch.prerelease, "beta");
  assert.strictEqual(mainBranch.channel, "beta");
  assert.ok(releaseBranch, "expected a release branch entry");
});
