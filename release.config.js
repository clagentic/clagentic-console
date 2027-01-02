var config = {
  repositoryUrl: "https://github.com/clagentic/clagentic-console.git",
  branches: [
    { name: "main", prerelease: "beta", channel: "beta" },
    { name: "release" }
  ],
  plugins: [
    "@semantic-release/commit-analyzer",
    "@semantic-release/release-notes-generator",
    ["@semantic-release/changelog", { changelogFile: "CHANGELOG.md" }],
    "@semantic-release/npm",
    ["@semantic-release/git", {
      assets: ["package.json", "CHANGELOG.md"],
      message: "Release ${nextRelease.version}"
    }],
    ["@semantic-release/github", {
      // No comment and no released label at any release: another tool tells reporters,
      // and they should hear it once.
      successCommentCondition: false,
      // The page never carries the list of changes, not a cut one either: GitHub
      // refuses a long body, and it does so after the tag and the package are out.
      releaseBodyTemplate: [
        "Clagentic: Console <%= nextRelease.version %>.",
        "",
        "```",
        "npm install -g @clagentic/console@<%= nextRelease.channel || 'latest' %>",
        "clagentic-console --restart",
        "```",
        "",
        "[List of changes](https://github.com/clagentic/clagentic-console/blob/<%= nextRelease.gitTag %>/CHANGELOG.md)"
      ].join("\n")
    }]
  ]
}

module.exports = config
