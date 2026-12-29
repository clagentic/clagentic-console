"use strict";
// Reads one commit of a public GitHub repository without a working copy: finds a
// skill in it, lists the skill's files and reads their bytes. Nothing is checked
// out, so no attribute, filter or hook of the repository has an effect, and git
// is given no configuration of the system or of the person.

// The address and protocols of a source. A test puts its own in.
var SOURCE = { address: function (source) { return "https://github.com/" + source + ".git"; }, protocols: "https" };
var LIMITS = { looksForOne: 2, looks: 6, fetchMs: 60000, fetchFileBytes: 200 * 1000 * 1000, files: 500, bytes: 20 * 1000 * 1000, skillMd: 200000 };

// Why a request is not carried out, or null. `commit` is checked when given one.
function refusal(source, skill, commit) {
  var parts = typeof source === "string" && /^[A-Za-z0-9][A-Za-z0-9-]*\/([A-Za-z0-9._-]+)$/.exec(source);
  if (commit !== undefined && !/^[0-9a-fA-F]{40}$/.test(commit)) return "No commit to install is named. Reload the page and try again.";
  if (!parts || parts[1] === "." || parts[1] === "..") return "The source must be owner/repository on GitHub.";
  if (typeof skill !== "string" || !/^[a-zA-Z0-9_-]+$/.test(skill)) return "That is not a skill name the console installs.";
  return null;
}

// Handed to the reading process as source, so it uses nothing but its arguments.
// `req` is { url, protocols, limits, skill, commit? }, `tmp` an empty folder.
function readSkill(req, tmp) {
  var cp = require("child_process");
  var limits = req.limits;
  var env = {};
  Object.keys(process.env).forEach(function (k) { if (!/^GIT_/.test(k)) env[k] = process.env[k]; });
  Object.assign(env, {
    HOME: tmp, XDG_CONFIG_HOME: tmp, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: req.protocols, LC_ALL: "C",
  });
  // Git does not say why the program writing the pack died, so the file is asked.
  function filled(most) {
    var fs = require("fs");
    var packs = tmp + "/repo/objects/pack/";
    return fs.readdirSync(packs).some(function (name) { return fs.statSync(packs + name).size >= Math.floor(most / 512) * 512; });
  }
  // `most` bounds the size of any file git and the programs it starts may
  // write; the shell's limit, in blocks of 512 bytes, is inherited by them all.
  function git(what, args, input, most) {
    var argv = ["-c", "credential.helper=", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"].concat(args);
    var command = "git";
    if (most) {
      argv = ["-c", 'ulimit -f "$0" && exec git "$@"', String(Math.floor(most / 512))].concat(argv);
      command = "sh";
    }
    try {
      return cp.execFileSync(command, argv, {
        cwd: tmp, env: env, input: input, stdio: ["pipe", "pipe", "pipe"],
        timeout: limits.fetchMs, killSignal: "SIGKILL", maxBuffer: 64 * 1000 * 1000,
      });
    } catch (e) {
      var why = e.code === "ETIMEDOUT" ? "it took longer than " + limits.fetchMs / 1000 + " seconds"
        : e.code === "ENOBUFS" ? "the repository is larger than the console reads"
        : most && filled(most) ? "the repository is larger than the console fetches"
        : String(e.stderr || e.message).trim().split("\n").pop();
      throw new Error("Git could not " + what + ": " + why);
    }
  }

  var commit = req.commit;
  if (!commit) {
    var head = /^([0-9a-f]{40})\tHEAD$/m.exec(String(git("read the repository", ["ls-remote", "--", req.url, "HEAD"])));
    if (!head) throw new Error("The repository has no commit.");
    commit = head[1];
  }
  git("make a temporary repository", ["init", "--quiet", "--bare", "--template=", "repo"]);
  // The pack is kept as one file, so the limit on a file bounds what a fetch lays down.
  git("fetch the commit", ["-c", "fetch.unpackLimit=1", "-C", "repo", "fetch", "--quiet", "--depth=1", "--no-tags", "--no-recurse-submodules", "--", req.url, commit], undefined, limits.fetchFileBytes);
  var entries = String(git("list the commit", ["-C", "repo", "ls-tree", "-r", "-l", "-z", commit])).split("\0").filter(Boolean)
    .map(function (line) {
      var m = /^(\d+) \w+ ([0-9a-f]+) +(\d+|-)\t([\s\S]*)$/.exec(line);
      // A name that would not stay inside the folder, or that is not text.
      var safe = m[4].indexOf("\ufffd") === -1 && m[4].split("/").every(function (s) {
        return s !== "" && s !== "." && s !== ".." && s.toLowerCase() !== ".git";
      });
      return { mode: m[1], blob: m[2], size: Number(m[3]) || 0, path: m[4], safe: safe };
    });
  function isFile(e) { return e.safe && (e.mode === "100644" || e.mode === "100755"); }
  function contents(list) {
    var out = git("read the files", ["-C", "repo", "cat-file", "--batch"], list.map(function (e) { return e.blob + "\n"; }).join(""));
    var at = 0;
    return list.map(function () {
      var end = out.indexOf(10, at);
      var size = Number(out.toString("utf8", at, end).split(" ")[2]);
      at = end + size + 2;
      return out.subarray(end + 1, end + 1 + size);
    });
  }
  function field(text, key) {
    var front = (/^\ufeff?---\r?\n([\s\S]*?)\r?\n---/.exec(text) || ["", ""])[1];
    var m = new RegExp("^[\"']?" + key + "[\"']?[ \\t]*:(.*(?:\\r?\\n(?:[ \\t]+|- ).*)*)", "m").exec(front);
    return m ? m[1].trim() : "";
  }

  // A skill is found by the name in its SKILL.md, whatever its folder is called.
  var documents = entries.filter(function (e) { return isFile(e) && /(^|\/)SKILL\.md$/.test(e.path); });
  var texts = contents(documents).map(String);
  var found = documents.filter(function (e, i) {
    return field(texts[i], "name").replace(/^(["'])(.*?)\1.*$|\s+#.*$/, "$2").toLowerCase() === req.skill.toLowerCase();
  });
  var at = " in this repository at commit " + commit.slice(0, 7) + ".";
  if (!found.length) throw new Error("There is no skill named \"" + req.skill + "\"" + at);
  if (found.length > 1) throw new Error("The name is not clear: " + found.length + " folders hold a skill named \"" + req.skill + "\"" + at);

  var folder = found[0].path.slice(0, -"SKILL.md".length);
  var inside = entries.filter(function (e) { return e.path.indexOf(folder) === 0; });
  var files = inside.filter(isFile);
  if (inside.length > limits.files) throw new Error("The skill has more than " + limits.files + " files.");
  if (files.reduce(function (sum, e) { return sum + e.size; }, 0) > limits.bytes) throw new Error("The skill holds more than " + limits.bytes / 1000000 + " MB.");
  if (found[0].size > limits.skillMd) throw new Error("Its SKILL.md is larger than " + limits.skillMd / 1000 + " kB.");
  var bytes = contents(files);
  var skillMd = texts[documents.indexOf(found[0])];
  return {
    commit: commit,
    folder: folder.slice(0, -1),
    skillMd: skillMd,
    files: files.map(function (e, i) {
      var executable = e.mode === "100755";
      var script = executable || /\.(sh|bash|zsh|fish|py|js|mjs|cjs|ts|rb|pl|php|ps1|bat|cmd|lua)$/i.test(e.path) || String(bytes[i].subarray(0, 2)) === "#!";
      return { path: e.path.slice(folder.length), mode: e.mode, blob: e.blob, size: e.size, executable: executable, script: script, bytes: bytes[i] };
    }),
    leftOut: inside.filter(function (e) { return !isFile(e); }).map(function (e) {
      var why = !e.safe ? "a name that leads out of the folder" : e.mode === "120000" ? "a link" : e.mode === "160000" ? "a submodule" : "not a plain file";
      return { path: e.path.slice(folder.length), why: why };
    }),
  };
}

module.exports = { SOURCE: SOURCE, LIMITS: LIMITS, refusal: refusal, readSkill: readSkill };
