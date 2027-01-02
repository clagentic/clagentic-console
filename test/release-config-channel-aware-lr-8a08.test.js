// release-config-channel-aware-lr-8a08.test.js
//
// The release tool stays silent: at a beta and at a stable release it neither
// comments on nor labels any pull request or issue. And its release page is
// short at any length of the list of changes.
//
// The gate is `successCommentCondition`, which @semantic-release/github reads
// itself. So this runs the plugin's own success step with the options from
// release.config.js and a stand-in for GitHub that records every write; a copy
// of the plugin's logic here could disagree with it and still pass.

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

// The last row takes the gate out, to show that the stand-in does record writes
// and that the silent rows are not silent because it is broken.
var allowedToWrite = { successCommentCondition: undefined, releasedLabels: ["allowed"] };

[
  { name: "a beta", nextRelease: { version: "1.6.0-beta.3", channel: "beta" }, writes: [] },
  { name: "a stable release with no channel", nextRelease: { version: "1.6.0" }, writes: [] },
  { name: "a stable release with a null channel", nextRelease: { version: "1.6.0", channel: null }, writes: [] },
  {
    name: "a stable release with the gate taken out",
    options: allowedToWrite,
    nextRelease: { version: "1.6.0" },
    writes: [
      "comment #" + ISSUE + " with the version",
      "comment #" + PULL_REQUEST + " with the version",
      "label #" + ISSUE + " allowed",
      "label #" + PULL_REQUEST + " allowed"
    ]
  }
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

    await plugin.success(Object.assign({}, findGithubPluginConfig(config), row.options), context, {
      Octokit: gitHubStandIn(row.nextRelease.version, writes)
    });

    assert.deepStrictEqual(writes.sort(), row.writes);
  });
});

// GitHub's own limit on the text of a release.
var BODY_LIMIT = 125000;

var LONG_NOTES = "* a change in the list\n".repeat(10000);

[
  {
    name: "a beta",
    branch: { name: "main", type: "prerelease", prerelease: "beta", channel: "beta" },
    version: "1.6.0-beta.3",
    channel: "beta",
    install: "@beta"
  },
  {
    name: "a stable release",
    branch: { name: "release", type: "release", main: true },
    version: "1.6.0",
    channel: null,
    install: "@latest"
  }
].forEach(function (row) {
  test("publish step makes a short page for " + row.name + " with a very long list of changes", async function () {
    var plugin = await import("@semantic-release/github");
    var pages = [];
    var log = function () {};
    var Octokit = class {
      async request(route, params) {
        if (route === "GET /repos/{owner}/{repo}") {
          return { data: { clone_url: "https://github.com/owner/repo.git", permissions: { push: true } } };
        }
        assert.strictEqual(route, "POST /repos/{owner}/{repo}/releases");
        if (params.body.length > BODY_LIMIT) {
          throw new Error("body is too long (maximum is 125000 characters)");
        }
        pages.push(params);
        return { data: { html_url: "", id: 1 } };
      }
    };
    assert.ok(LONG_NOTES.length > 200000);

    await plugin.publish(Object.assign({}, findGithubPluginConfig(config)), {
      env: { GITHUB_TOKEN: "stand-in" },
      options: { repositoryUrl: "https://github.com/owner/repo.git" },
      branch: row.branch,
      nextRelease: { version: row.version, channel: row.channel, gitTag: "v" + row.version, name: "v" + row.version, notes: LONG_NOTES },
      logger: { log: log, warn: log, error: log }
    }, { Octokit: Octokit });

    assert.strictEqual(pages.length, 1);
    var body = pages[0].body;
    assert.ok(body.length < 1000, "page text is " + body.length + " characters");
    assert.ok(body.includes("Clagentic: Console " + row.version + "."), body);
    assert.ok(body.includes("npm install -g @clagentic/console" + row.install + "\n"), body);
    assert.ok(body.includes("clagentic-console --restart"), body);
    assert.ok(body.includes("https://github.com/clagentic/clagentic-console/blob/v" + row.version + "/CHANGELOG.md"), body);
    assert.ok(!body.includes("a change in the list"), body);
  });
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
