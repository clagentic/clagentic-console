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
      successCommentCondition: false
    }]
  ]
}

module.exports = config
