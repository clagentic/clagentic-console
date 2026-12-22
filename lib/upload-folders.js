// Where one project keeps uploaded files: one folder per upload in the temp
// directory, private to the account the file is for. The console may run as
// root, so the order is fixed: folder made, file written and closed, then the
// file and last the folder handed to the account. Nothing is written into a
// folder that already belongs to someone else.

var crypto = require("crypto");
var fs = require("fs");
var os = require("os");
var path = require("path");
var { removeFolders } = require("./os-users");

var PREFIX = "clagentic-console-upload-";
// Removal blocks the console, also while it stops, so the limit is short.
var REMOVAL_LIMIT_MS = 5000;

// Earlier versions kept a project's uploads in one folder of a fixed name.
function removeEarlierFolder(cwd) {
  var hash = crypto.createHash("sha256").update(cwd).digest("hex").substring(0, 12);
  removeFolders([path.join(os.tmpdir(), "clagentic-" + hash)], REMOVAL_LIMIT_MS);
}

function createUploadFolders(cwd) {
  var made = new Set();
  removeEarlierFolder(cwd);

  /**
   * Stores `data` as `name` (a cleaned file name) and returns its path.
   * account: { uid, gid } to hand the file to, or null to keep it as the
   * console's own. Throws, leaving nothing behind, when any step fails.
   */
  function store(name, data, account) {
    var dir = fs.mkdtempSync(path.join(os.tmpdir(), PREFIX));
    try {
      var file = path.join(dir, name);
      fs.writeFileSync(file, data, { flag: "wx", mode: 0o600 });
      if (account) {
        fs.chownSync(file, account.uid, account.gid);
        fs.chownSync(dir, account.uid, account.gid);
      }
      made.add(dir);
      return file;
    } catch (e) {
      removeFolders([dir], REMOVAL_LIMIT_MS);
      throw e;
    }
  }

  function removeAll() {
    removeFolders(Array.from(made), REMOVAL_LIMIT_MS);
    made.clear();
  }

  return { store: store, removeAll: removeAll };
}

module.exports = { createUploadFolders: createUploadFolders };
