var fs = require("fs")
var path = require("path")

// A stable release may have a text of its own for its page, in
// docs/releases/X.Y.Z.md. The texts go into the page template as base64: no sign
// in them can end a template tag or be run.
var textDir = path.join(__dirname, "docs", "releases")
var texts = {}
if (fs.existsSync(textDir)) {
  fs.readdirSync(textDir).forEach(function (name) {
    var match = /^(\d+\.\d+\.\d+)\.md$/.exec(name)
    if (match) texts[match[1]] = fs.readFileSync(path.join(textDir, name)).toString("base64")
  })
}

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
        "<% var text = (" + JSON.stringify(texts) + ")[nextRelease.version] %>" +
        "<% if (text) { %><%= Buffer.from(text, 'base64').toString() %><% } else { %>" +
        "Clagentic: Console <%= nextRelease.version %>.",
        "",
        "```",
        "npm install -g @clagentic/console@<%= nextRelease.channel || 'latest' %>",
        "clagentic-console --restart",
        "```<% } %>",
        "",
        "[List of changes](https://github.com/clagentic/clagentic-console/blob/<%= nextRelease.gitTag %>/CHANGELOG.md)"
      ].join("\n")
    }]
  ]
}

module.exports = config
