// release-finish.test.js
//
// What a release still owes once its tag and package are out: the missing page
// (.github/scripts/finish-release.js, against a stand-in for GitHub and for
// npm's answer) and the version files on main (the workflow's own shell steps,
// run on throwaway repositories with a bare remote). Nothing here reaches
// GitHub or npm.

var test = require("node:test");
var assert = require("node:assert");
var fs = require("fs");
var os = require("os");
var path = require("path");
var http = require("http");
var childProcess = require("child_process");

var ROOT = path.join(__dirname, "..");
var SCRIPT = path.join(ROOT, ".github", "scripts", "finish-release.js");
var script = require(SCRIPT);
var yml = fs.readFileSync(path.join(ROOT, ".github", "workflows", "release.yml"), "utf8");

var finishJob = yml.slice(yml.indexOf("\n  finish:\n"));

function runBlock(stepName) {
  var step = yml.slice(yml.indexOf("- name: " + stepName));
  var match = /run: \|\n((?: {10}.*\n|\n)+)/.exec(step);
  assert.ok(match, "expected a run block in step " + stepName);
  return match[1].replace(/^ {10}/gm, "");
}

var GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid"
};

function git(cwd, args) {
  return childProcess.execFileSync("git", args, {
    cwd: cwd,
    env: Object.assign({}, process.env, GIT_ENV),
    encoding: "utf8",
    stdio: "pipe"
  }).trim();
}

var VERSION_FILES = ["CHANGELOG.md", "package.json", "package-lock.json", "lib/generated/claude-model-catalog.json"];
// What a stable release commits; it leaves the lockfile alone.
var RELEASE_CHANGES = ["CHANGELOG.md", "package.json", "lib/generated/claude-model-catalog.json"];

// The dependency stands well apart from the version, as in a real package.json.
function commitVersion(repo, version, dependency, files) {
  fs.mkdirSync(path.join(repo, "lib", "generated"), { recursive: true });
  var content = { version: version, a: 1, b: 2, c: 3, d: 4, e: 5, dependency: dependency || "1" };
  (files || VERSION_FILES).forEach(function (file) {
    fs.writeFileSync(path.join(repo, file), JSON.stringify(content, null, 2) + "\n");
  });
  git(repo, ["add"].concat(files || VERSION_FILES));
  git(repo, ["commit", "-q", "-m", "version " + version]);
}

// --- the page ---

// A repository that holds the two tags, an npm that shows what the row says,
// and a GitHub that has the pages the row says and records every other call.
async function standIns(t, row) {
  var repo = fs.mkdtempSync(path.join(os.tmpdir(), "finish-page-"));
  git(repo, ["init", "-q", "-b", "main"]);
  commitVersion(repo, "1.2.3");
  git(repo, ["tag", "v1.2.3"]);
  git(repo, ["tag", "v1.2.3-beta.4"]);
  (row.laterTags || []).forEach(function (tag) { git(repo, ["tag", tag]); });
  var bin = fs.mkdtempSync(path.join(os.tmpdir(), "finish-npm-"));
  var answer = row.npmShows ? "echo " + row.npmShows : "echo 'npm error code E404' >&2; exit 1";
  fs.writeFileSync(path.join(bin, "npm"), "#!/bin/sh\n" + answer + "\n", { mode: 0o755 });

  var writes = [];
  var server = http.createServer(function (request, response) {
    var text = "";
    request.on("data", function (chunk) { text += chunk; });
    request.on("end", function () {
      var send = function (status, data) {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(data));
      };
      var url = request.url;
      if (request.method === "GET" && url === "/repos/clagentic/clagentic-console") {
        return send(200, { clone_url: "https://github.com/clagentic/clagentic-console.git", permissions: { push: true } });
      }
      if (request.method === "GET" && url.startsWith("/repos/clagentic/clagentic-console/releases/tags/")) {
        return row.pageThere ? send(200, { id: 1 }) : send(404, { message: "Not Found" });
      }
      writes.push({ call: request.method + " " + url, body: text ? JSON.parse(text) : null });
      send(201, { id: 2, html_url: "" });
    });
  });
  await new Promise(function (resolve) { server.listen(0, "127.0.0.1", resolve); });
  t.after(function () { server.close(); });

  var output = path.join(bin, "output");
  fs.writeFileSync(output, "");
  var env = Object.assign({}, process.env, GIT_ENV, {
    PATH: bin + path.delimiter + process.env.PATH,
    GITHUB_API_URL: "http://127.0.0.1:" + server.address().port,
    GITHUB_TOKEN: "stand-in",
    GITHUB_OUTPUT: output,
    http_proxy: "",
    HTTP_PROXY: ""
  });
  return { repo: repo, env: env, writes: writes, output: output };
}

var PAGE_CALL = "POST /repos/clagentic/clagentic-console/releases";

[
  { name: "a stable tag with no page", input: "v1.2.3", npmShows: "1.2.3", tag: "v1.2.3", prerelease: false, latest: "true", channel: "latest" },
  { name: "a beta given without the v", input: "1.2.3-beta.4", npmShows: "1.2.3-beta.4", tag: "v1.2.3-beta.4", prerelease: true, latest: "false", channel: "beta" },
  { name: "a tag whose page is there", input: "v1.2.3", npmShows: "1.2.3", pageThere: true, tag: "v1.2.3" },
  { name: "no tag", input: "", refused: /No tag given/ },
  { name: "a text that is no tag", input: "latest", refused: /is not a release tag/ },
  { name: "a tag that does not exist", input: "v9.9.9", npmShows: "9.9.9", refused: /There is no tag v9\.9\.9/ },
  { name: "a version npm does not show", input: "v1.2.3", refused: /can take a quarter of an hour/ },
  { name: "a stable tag that is not the newest", input: "v1.2.3", npmShows: "1.2.3", laterTags: ["v1.10.0"], refused: /only finishes the newest stable release, which is v1\.10\.0/ }
].forEach(function (row) {
  test("finish: " + row.name, async function (t) {
    var world = await standIns(t, row);
    var run = script.finish(row.input, world.env, world.repo);

    if (row.refused) {
      await assert.rejects(run, row.refused);
      assert.deepStrictEqual(world.writes, []);
      assert.strictEqual(fs.readFileSync(world.output, "utf8"), "");
      return;
    }
    await run;
    assert.strictEqual(fs.readFileSync(world.output, "utf8"), "tag=" + row.tag + "\n");
    if (row.pageThere) {
      assert.deepStrictEqual(world.writes, []);
      return;
    }
    assert.deepStrictEqual(world.writes.map(function (w) { return w.call; }), [PAGE_CALL]);
    var page = world.writes[0].body;
    assert.strictEqual(page.tag_name, row.tag);
    assert.strictEqual(page.name, row.tag);
    assert.strictEqual(page.prerelease, row.prerelease);
    assert.strictEqual(page.make_latest, row.latest);
    assert.ok(page.body.includes("@clagentic/console@" + row.channel + "\n"), page.body);
    assert.ok(page.body.includes("/blob/" + row.tag + "/CHANGELOG.md"), page.body);
  });
});

test("finish: run as the workflow runs it, a refusal is an error line and a red step", function () {
  var result = childProcess.spawnSync(process.execPath, [SCRIPT], {
    env: Object.assign({}, process.env, { FINISH_TAG: "", GITHUB_OUTPUT: "" }),
    encoding: "utf8"
  });
  assert.strictEqual(result.status, 1);
  assert.match(result.stdout, /^::error::No tag given/);
});

// --- the version files ---

var MAIN_STEP = "Bring the stable version files to main";
var BETA_STEP = "Sync release tags into main";

// origin holds main at the promoted beta, or further as the row says, and release
// one release commit past that beta, as a stable run leaves them; with no
// stableTag the run failed before its tag.
function releasedRepo(row) {
  var base = fs.mkdtempSync(path.join(os.tmpdir(), "finish-files-"));
  var origin = path.join(base, "origin.git");
  var work = path.join(base, "work");
  git(base, ["init", "-q", "--bare", "-b", "main", origin]);
  git(base, ["clone", "-q", origin, work]);
  commitVersion(work, "1.2.3-beta.4");
  git(work, ["tag", "v1.2.3-beta.4"]);
  git(work, ["checkout", "-q", "-b", "release"]);
  if (row.stableTag) {
    commitVersion(work, "1.2.3", "1", RELEASE_CHANGES);
    git(work, ["tag", row.stableTag]);
  }
  git(work, ["push", "-q", "origin", "release", "--tags"]);
  git(work, ["checkout", "-q", "-B", "main", "v1.2.3-beta.4"]);
  if (row.mainVersion || row.mainDependency) {
    commitVersion(work, row.mainVersion || "1.2.3-beta.4", row.mainDependency, row.mainFiles);
  }
  // Main holds the release's commits, as after a merge that kept its own files.
  if (row.merged) git(work, ["merge", "-q", "-s", "ours", "-m", "merge release", "release"]);
  git(work, ["push", "-q", "origin", "main"]);
  // The beta job runs on main; the stable run's checkout is of release.
  git(work, ["checkout", "-q", row.step === BETA_STEP ? "main" : "release"]);
  // The step compares versions with the installed semver.
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(work, "node_modules"));
  return { origin: origin, work: work };
}

[
  { name: "a stable run that pushed its tag", stableTag: "v1.2.3", main: "1.2.3" },
  { name: "a stable run that failed before its tag", main: "1.2.3-beta.4", said: /main is not touched/ },
  { name: "main already ahead", stableTag: "v1.2.3", mainVersion: "1.3.0-beta.1", main: "1.3.0-beta.1", said: /left as it is/ },
  { name: "by hand with a stable tag", stableTag: "v1.2.3", tag: "v1.2.3", main: "1.2.3" },
  { name: "by hand with a beta tag", stableTag: "v1.2.3", tag: "v1.2.3-beta.4", main: "1.2.3-beta.4", said: /is a beta/ },
  { name: "a dependency changed on main since the beta", stableTag: "v1.2.3", mainDependency: "2", mainFiles: ["package.json", "package-lock.json"], main: "1.2.3", dependency: "2" },
  { name: "main changed where the release did", stableTag: "v1.2.3", mainVersion: "1.2.3-beta.5", main: "1.2.3-beta.5", red: true, said: /do not apply cleanly/ },
  { name: "main holds the release's commits but not its version", stableTag: "v1.2.3", merged: true, main: "1.2.3-beta.4", red: true, said: /already holds the commits/ },
  { name: "a beta started with release ahead of main", step: BETA_STEP, stableTag: "v1.2.3", main: "1.2.3-beta.4" }
].forEach(function (row) {
  test("version files: " + row.name, function () {
    var repo = releasedRepo(row);
    var result = childProcess.spawnSync("bash", ["-e", "-c", runBlock(row.step || MAIN_STEP)], {
      cwd: repo.work,
      env: Object.assign({}, process.env, GIT_ENV, {
        FINISH_TAG: row.tag || "",
        APP_TOKEN: "stand-in",
        GITHUB_REPOSITORY: "owner/repo",
        // The step's push goes to the throwaway remote.
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "url." + repo.origin + ".insteadOf",
        GIT_CONFIG_VALUE_0: "https://x-access-token:stand-in@github.com/owner/repo.git"
      }),
      encoding: "utf8"
    });

    assert.strictEqual(result.status, row.red ? 1 : 0, result.stdout + result.stderr);
    var onMain = function (file) { return JSON.parse(git(repo.origin, ["show", "main:" + file])); };
    // The beta job restores three files; the catalog comes with the merge.
    (row.step === BETA_STEP ? VERSION_FILES.slice(0, 3) : RELEASE_CHANGES).forEach(function (file) {
      assert.strictEqual(onMain(file).version, row.main, file);
    });
    assert.strictEqual(onMain("package.json").dependency, row.dependency || "1");
    assert.strictEqual(onMain("package-lock.json").dependency, row.dependency || "1");
    if (row.said) assert.match(result.stdout, row.said);
  });
});

test("the job that finishes runs after stable whatever its result, and by hand with type finish", function () {
  var head = finishJob.slice(0, finishJob.indexOf("steps:"));
  assert.match(head, /needs: stable\n/);
  assert.match(head, /if: >-\n\s+always\(\) &&/);
  assert.match(head, /refs\/heads\/release' && github\.event\.inputs\.type == 'release'/);
  assert.match(head, /refs\/heads\/main' && github\.event\.inputs\.type == 'finish'/);
  assert.doesNotMatch(head, /id-token|environment:/);
  assert.match(finishJob, /if: github\.event\.inputs\.type == 'finish'\n\s+run: node \.github\/scripts\/finish-release\.js/);
  assert.match(finishJob, /FINISH_TAG: \$\{\{ github\.event\.inputs\.beta_ref \}\}/);
  assert.match(finishJob, /if: always\(\) && \(github\.event\.inputs\.type == 'release' \|\| steps\.page\.outputs\.tag != ''\)/);
});
