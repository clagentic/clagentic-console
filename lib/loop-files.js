// Everything done to a loop's folder and to the three files it runs: PROMPT.md,
// JUDGE.md and LOOP.json. The files are read here once, so that what is
// compared, what is shown and what runs are the same bytes, and the fingerprint
// is made of exactly those.
//
// Every function takes the account to work as. In os-users mode that is a
// person's Linux account, and the work is done in one process of it per request,
// so that the system's own rights decide. Without os-users mode it is null and
// the console does the same work itself.

var fs = require("fs");
var path = require("path");
var crypto = require("crypto");
var execFileSync = require("child_process").execFileSync;
var { asUser } = require("./os-users");
var { logSwallowed } = require("./log-swallowed");

var NAMES = ["PROMPT.md", "JUDGE.md", "LOOP.json"];

// Limits of the process of an account: how long it may run, how large one file
// may be, and how much it may answer.
var LIMIT_MS = 10000;
var FILE_BYTES = 1024 * 1024;
var READ_ANSWER_BYTES = 6 * 1024 * 1024;
var STATE_ANSWER_BYTES = 64 * 1024;
var STATE_ANSWER_BYTES_PER_FOLDER = 2 * 1024;

// For how long a failed read, or a file that could not be read, stands for what
// is only shown.
var FAILURE_KEPT_MS = 60 * 1000;

// A file is its bytes, null when there is none, false when it is there and
// cannot be read, or 0 when a link stands in its place that is not followed.
// Each gives a fingerprint of its own.
function fingerprintOf(crypto, bytes) {
  var hash = crypto.createHash("sha256");
  bytes.forEach(function (b) {
    if (b === null || b === false || b === 0) {
      hash.update(b === null ? "-;" : b === false ? "!;" : "@;");
      return;
    }
    hash.update("+" + b.length + ":");
    hash.update(b);
  });
  return hash.digest("hex");
}

// The work on the folder itself. It runs in this process, or alone in the
// process of an account, to which it is handed as source: it uses nothing but
// its own arguments, and every path and text is in `request`.
function work(fs, path, crypto, request, fingerprintOf) {
  var C = fs.constants;
  var notes = [];

  function failure(code, where) {
    var e = new Error(code);
    e.code = code;
    e.path = where;
    return e;
  }

  // What stands in the way, for the person: the nearest folder that exists,
  // whose it is and who asked.
  function failed(e, dir) {
    var folder = dir;
    var owner = null;
    for (;;) {
      try { owner = fs.statSync(folder).uid; break; } catch (err) {
        if (folder === path.dirname(folder)) break;
        folder = path.dirname(folder);
      }
    }
    return { code: e.code || e.message, path: e.path || dir, folder: folder, owner: owner, self: process.getuid ? process.getuid() : null };
  }

  function isLink(file) {
    try { return fs.lstatSync(file).isSymbolicLink(); } catch (e) { return false; }
  }

  // Without blocking, so that a named pipe in a file's place is not waited for.
  // With `noFollow`, the open itself refuses a link in the file's place.
  function readOne(dir, name) {
    var file = path.join(dir, name);
    var fd = null;
    try {
      fd = fs.openSync(file, C.O_RDONLY | C.O_NONBLOCK | (request.noFollow ? C.O_NOFOLLOW : 0));
      var st = fs.fstatSync(fd);
      if (!st.isFile()) return false;
      if (request.fileBytes && st.size > request.fileBytes) throw failure("EFBIG", file);
      return fs.readFileSync(fd);
    } catch (e) {
      if (e.code === "ENOENT") return null;
      if (e.code === "EFBIG") throw e;
      if (e.code === "ELOOP" && request.noFollow && isLink(file)) return 0;
      notes.push({ name: name, code: e.code, message: e.message });
      return false;
    } finally {
      if (fd !== null) fs.closeSync(fd);
    }
  }

  function readAll(dir) {
    return request.names.map(function (name) { return readOne(dir, name); });
  }

  function isThere(file) {
    try { fs.lstatSync(file); return true; } catch (e) { return false; }
  }

  // Whether each file is there: one that cannot be read counts only where it
  // can be seen to be there.
  function linksIn(bytes) {
    return request.names.filter(function (name, i) { return bytes[i] === 0; });
  }

  function presentIn(dir, bytes) {
    return bytes.map(function (b, i) { return b !== null && (b !== false || isThere(path.join(dir, request.names[i]))); });
  }

  // What is kept of LOOP.json: a known loop mode and a whole number of
  // iterations, so that the answer for many folders stays small. Null when there
  // is none or it is not JSON, of which only that is said.
  function loopOf(bytes) {
    if (!bytes[2]) return null;
    var json;
    try {
      json = JSON.parse(bytes[2].toString("utf8")) || {};
    } catch (e) {
      return null;
    }
    return {
      loopMode: json.loopMode === "simple" || json.loopMode === "judge" ? json.loopMode : undefined,
      maxIterations: Number.isInteger(json.maxIterations) ? json.maxIterations : undefined,
    };
  }

  function state(dir) {
    try {
      var bytes = readAll(dir);
      var loop = loopOf(bytes);
      if (bytes[2] && !loop) notes.push({ name: "LOOP.json parse", message: "it is not JSON" });
      return {
        unreadable: bytes.indexOf(false) !== -1,
        empty: bytes.every(function (b) { return b === null; }),
        fingerprint: fingerprintOf(crypto, bytes),
        present: presentIn(dir, bytes),
        links: linksIn(bytes),
        loop: loop,
      };
    } catch (e) {
      return { error: (e.path || dir) + ": " + (e.code || e.message) };
    }
  }

  // The mode of the file that is about to be replaced; null for a new one, and
  // where what stands there is no file of this folder.
  function modeOf(file) {
    try {
      var st = fs.lstatSync(file);
      return st.isFile() ? st.mode & 511 : null;
    } catch (e) {
      if (e.code !== "ENOENT") notes.push({ name: "file mode", code: e.code, message: e.message });
      return null;
    }
  }

  // With `rename`, every file is written under a new name of its own first and
  // then renamed into place, so that a write that fails changes nothing else.
  // The new file has the mode of the one it replaces before it has the content.
  function write(dir) {
    fs.mkdirSync(dir, { recursive: true });
    var made = [];
    try {
      request.files.forEach(function (file) {
        var target = path.join(dir, file.name);
        var content = Buffer.from(file.data, "base64");
        if (!request.rename) {
          fs.writeFileSync(target, content, { flag: C.O_WRONLY | C.O_CREAT | C.O_TRUNC | C.O_NONBLOCK });
          return;
        }
        if (isThere(target) && fs.lstatSync(target).isDirectory()) throw failure("EISDIR", target);
        var temp = target + "." + crypto.randomBytes(8).toString("hex") + ".tmp";
        var mode = modeOf(target);
        var fd = fs.openSync(temp, "wx", mode === null ? 438 : 384);
        made.push({ temp: temp, target: target });
        try {
          if (mode !== null) fs.fchmodSync(fd, mode);
          fs.writeFileSync(fd, content);
        } finally {
          fs.closeSync(fd);
        }
      });
      while (made.length) {
        fs.renameSync(made[0].temp, made[0].target);
        made.shift();
      }
    } finally {
      made.forEach(function (m) {
        try { fs.unlinkSync(m.temp); } catch (e) { notes.push({ name: "temporary file", code: e.code, message: e.message }); }
      });
    }
  }

  function remove(dir) {
    var st;
    try { st = fs.lstatSync(dir); } catch (e) {
      if (e.code === "ENOENT") return;
      throw e;
    }
    // With `check`, asked first, so that nothing is emptied that cannot then be
    // taken away.
    if (request.check) {
      fs.accessSync(path.dirname(dir), C.W_OK | C.X_OK);
      if (st.isDirectory()) fs.accessSync(dir, C.W_OK | C.X_OK);
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }

  var answer = {};
  try {
    if (request.op === "read") {
      var bytes = readAll(request.dir);
      answer.files = bytes.map(function (b) { return b ? b.toString("base64") : b; });
      answer.present = presentIn(request.dir, bytes);
      answer.loop = loopOf(bytes);
    } else if (request.op === "state") {
      answer.states = request.dirs.map(state);
    } else if (request.op === "write") {
      write(request.dir);
    } else if (request.op === "remove") {
      remove(request.dir);
    } else {
      throw failure("EINVAL", request.dir);
    }
  } catch (e) {
    answer.failed = failed(e, request.dir);
  }
  answer.notes = notes;
  return answer;
}

// What the process of an account runs. Its request comes on standard input,
// which others cannot read as they can a command line.
var SCRIPT = [
  fingerprintOf.toString(),
  work.toString(),
  "var fs = require('fs');",
  "var request = JSON.parse(fs.readFileSync(0, 'utf8'));",
  "process.stdout.write(JSON.stringify(work(fs, require('path'), require('crypto'), request, fingerprintOf)));",
].join("\n");

function failureText(f) {
  if (f.code === "EFBIG") return f.path + " is too large.";
  if (f.code !== "EACCES" && f.code !== "EPERM") return "Could not handle " + f.path + " (" + f.code + ").";
  if (f.owner !== null && f.owner !== f.self) {
    return "Your account may not change the folder " + f.folder + ": it belongs to another account. An administrator can hand it over.";
  }
  return "Your account may not change " + f.path + ".";
}

function runAs(account, request, answerBytes) {
  var spec = asUser(account, process.execPath, ["-e", SCRIPT], {
    input: JSON.stringify(request),
    cwd: "/",
    encoding: "utf8",
    timeout: LIMIT_MS,
    killSignal: "SIGKILL",
    maxBuffer: answerBytes,
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    return JSON.parse(execFileSync(spec.command, spec.args, spec.options));
  } catch (e) {
    throw new Error("The loop's files could not be handled: " + howItFailed(e) + ".");
  }
}

// How the process of an account failed: its own first words, or else how it
// ended. Never the error's message, which holds the command line.
function howItFailed(e) {
  if (e.code === "ETIMEDOUT") return "it did not end in time";
  if (e.code === "ENOBUFS") return "it answered with too much";
  if (e.name === "SyntaxError") return "its answer could not be understood";
  var said = String(e.stderr || "").trim().split("\n")[0];
  if (said) return said;
  if (e.signal) return "it was ended by " + e.signal;
  if (typeof e.status === "number") return "it ended with status " + e.status;
  return "it could not be run (" + e.code + ")";
}

// LOOP.json of files read in full; an empty object when it is not JSON, of
// which the log gets only that.
function configOf(text) {
  if (text === null) return {};
  try {
    return JSON.parse(text) || {};
  } catch (e) {
    logSwallowed("ralph-loop", "LOOP.json parse", new Error("it is not JSON"));
    return {};
  }
}

// One request, as `account` or (null) by the console itself. Throws with what to
// show a person.
function perform(account, request, answerBytes) {
  request.names = NAMES;
  // In os-users mode a loop's files are the files in its folder.
  if (account) {
    request.fileBytes = FILE_BYTES;
    request.noFollow = true;
  }
  var answer = account ? runAs(account, request, answerBytes) : work(fs, path, crypto, request, fingerprintOf);
  answer.notes.forEach(function (n) { logSwallowed("ralph-loop", n.name + " " + request.op, n); });
  if (answer.failed) throw new Error(failureText(answer.failed));
  return answer;
}

function fromBytes(bytes) {
  var text = bytes.map(function (b) { return b ? b.toString("utf8") : null; });
  var config = configOf(text[2]);
  return {
    prompt: text[0],
    judge: text[1],
    loopJson: text[2],
    config: config,
    empty: bytes.every(function (b) { return b === null; }),
    unreadable: NAMES.filter(function (name, i) { return bytes[i] === false; }),
    links: NAMES.filter(function (name, i) { return bytes[i] === 0; }),
    fingerprint: fingerprintOf(crypto, bytes),
    bytes: bytes,
  };
}

// The files in `dir`; with no folder, none.
function read(dir, account) {
  if (!dir) return fromBytes([null, null, null]);
  var stamp = account ? stampOf(dir) : null;
  var answer = perform(account, { op: "read", dir: dir }, READ_ANSWER_BYTES);
  var files = fromBytes(answer.files.map(function (b) { return typeof b === "string" ? Buffer.from(b, "base64") : b; }));
  if (account) {
    keep(dir, account, stamp, {
      empty: files.empty,
      fingerprint: files.fingerprint,
      present: answer.present,
      links: files.links,
      unreadable: files.unreadable.length > 0,
      loop: answer.loop,
    });
  }
  return files;
}

// What the person is told of a file that is a link.
function linkProblem(files) {
  if (!files.links.length) return null;
  return files.links.join(" and ") + (files.links.length > 1 ? " are links" : " is a link") +
    ". A loop runs the files in its own folder: put a copy in the link's place.";
}

// Why the files have no prompt to run.
function promptProblem(files) {
  if (files.links.indexOf("PROMPT.md") !== -1) return "PROMPT.md is a link";
  return files.unreadable.indexOf("PROMPT.md") === -1 ? "Missing PROMPT.md" : "PROMPT.md cannot be read";
}

// The files as they are once the given texts are written over `files`.
// `change` may hold prompt, judge, loopJson and settings (kept inside LOOP.json).
function withChange(files, change) {
  var bytes = files.bytes.slice();
  if (change.prompt !== undefined) bytes[0] = Buffer.from(change.prompt, "utf8");
  if (change.judge !== undefined) bytes[1] = Buffer.from(change.judge, "utf8");
  if (change.loopJson !== undefined) bytes[2] = Buffer.from(change.loopJson, "utf8");
  if (change.settings !== undefined) {
    var json = Object.assign({}, files.config, { settings: change.settings });
    bytes[2] = Buffer.from(JSON.stringify(json, null, 2), "utf8");
  }
  return fromBytes(bytes);
}

function writeFiles(dir, account, files, rename) {
  perform(account, {
    op: "write",
    dir: dir,
    rename: rename,
    files: files.map(function (f) { return { name: f.name, data: f.data.toString("base64") }; }),
  }, STATE_ANSWER_BYTES);
}

// Makes the folder where it is missing and writes the files of `after` that
// differ from those of `before`.
function writeChanged(dir, before, after, account) {
  var changed = [];
  NAMES.forEach(function (name, i) {
    if (after.bytes[i] !== before.bytes[i]) changed.push({ name: name, data: after.bytes[i] });
  });
  if (account && !changed.length) return;
  writeFiles(dir, account, changed, !!account);
}

// The folder of a new loop and the files it starts with; `texts` as withChange.
function create(dir, texts, account) {
  var after = withChange(fromBytes([null, null, null]), texts);
  var files = [];
  NAMES.forEach(function (name, i) {
    if (after.bytes[i] !== null) files.push({ name: name, data: after.bytes[i] });
  });
  writeFiles(dir, account, files, true);
}

function remove(dir, account) {
  perform(account, { op: "remove", dir: dir, check: !!account }, STATE_ANSWER_BYTES);
}

// What is only shown (a list, the status of a loop being prepared) keeps the
// result of the last read as a person, and reads again when the stat values of
// the files change. The console takes those values for that alone: they are
// neither shown nor logged, and what is shown is what the person's process read.
var kept = new Map();

function stampOf(dir) {
  return NAMES.map(function (name) {
    try {
      var s = fs.lstatSync(path.join(dir, name));
      return [s.ino, s.size, s.mtimeMs, s.ctimeMs].join(",");
    } catch (e) {
      return "-";
    }
  }).join("|");
}

function keep(dir, account, stamp, value) {
  var again = value.error || value.unreadable;
  kept.set(account.uid + ":" + dir, { stamp: stamp, value: value, until: again ? Date.now() + FAILURE_KEPT_MS : null });
}

// For each { dir, account }: { empty, fingerprint, present, loop } or { error },
// with one process for all folders of an account that have to be read. A start
// never takes its files from here: it uses read().
function states(requests) {
  var results = [];
  var toRead = new Map();
  requests.forEach(function (request, i) {
    var stamp = stampOf(request.dir);
    var hit = kept.get(request.account.uid + ":" + request.dir);
    if (hit && hit.stamp === stamp && (!hit.until || Date.now() < hit.until)) {
      results[i] = hit.value;
      return;
    }
    var group = toRead.get(request.account.uid);
    if (!group) toRead.set(request.account.uid, group = { account: request.account, items: [] });
    group.items.push({ index: i, dir: request.dir, stamp: stamp });
  });
  toRead.forEach(function (group) {
    var values;
    try {
      values = perform(group.account, { op: "state", dirs: group.items.map(function (item) { return item.dir; }) },
        STATE_ANSWER_BYTES + group.items.length * STATE_ANSWER_BYTES_PER_FOLDER).states;
    } catch (e) {
      var failed = { error: e.message };
      values = group.items.map(function () { return failed; });
    }
    group.items.forEach(function (item, n) {
      results[item.index] = values[n];
      keep(item.dir, group.account, item.stamp, values[n]);
    });
  });
  return results;
}

// The rest is for installs without os-users mode only, where the console looks
// at the folder itself.

function present(dir) {
  return NAMES.map(function (name) {
    try {
      fs.accessSync(path.join(dir, name));
      return true;
    } catch (e) {
      logSwallowed("ralph-loop", name + " probe", e, { missingOk: true });
      return false;
    }
  });
}

function folderNames(base) {
  return fs.readdirSync(base);
}

function watch(dir, onChange) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { logSwallowed("ralph-loop", "watch dir create", e); }
  return fs.watch(dir, onChange);
}

module.exports = {
  SCRIPT: SCRIPT,
  read: read,
  promptProblem: promptProblem,
  linkProblem: linkProblem,
  withChange: withChange,
  writeChanged: writeChanged,
  create: create,
  remove: remove,
  states: states,
  present: present,
  folderNames: folderNames,
  watch: watch,
};
