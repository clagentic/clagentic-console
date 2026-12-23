// Where a path really is, and which links on the way to it are followed.
//
// A link is followed when it and every folder above it belong to uid 0, to the
// console's own account or to the owner of what the path leads to. A folder of
// uid 0 or of the console's account must also let only its owner rename entries
// in it: no write access for its group or for others, or the sticky bit. Git for
// a project and the access grants of os-users mode both go by this rule.

var fs = require("fs");
var path = require("path");

// As many links as the kernel follows in one path.
var MAX_LINKS = 40;

// Where `p` really is, and each link that was followed to get there. A part
// that does not exist is kept as written. Throws when that cannot be told.
function followLinks(p) {
  var full = path.resolve(p);
  var real = path.parse(full).root;
  var rest = full.slice(real.length).split(path.sep);
  var links = [];
  while (rest.length) {
    var name = rest.shift();
    if (!name || name === ".") continue;
    if (name === "..") {
      real = path.dirname(real);
      continue;
    }
    var next = path.join(real, name);
    var st = null;
    try {
      st = fs.lstatSync(next);
    } catch (e) {
      if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e;
    }
    if (!st || !st.isSymbolicLink()) {
      real = next;
      continue;
    }
    if (links.length >= MAX_LINKS) throw new Error("Too many links in " + full);
    links.push({ path: next, uid: st.uid });
    var target = fs.readlinkSync(next);
    if (path.isAbsolute(target)) real = path.parse(target).root;
    rest = target.split(path.sep).concat(rest);
  }
  return { real: real, links: links };
}

// The entry at `real`, a path without links, opened: { fd, uid }. The owner is
// read from the opened entry, so it is the owner of what is at that path.
// `flags` are added to those of the open. The caller closes fd.
function openEntry(real, flags) {
  var fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | (flags || 0));
  try {
    if (fs.readlinkSync("/proc/self/fd/" + fd) !== real) throw new Error(real + " changed while it was read");
    return { fd: fd, uid: fs.fstatSync(fd).uid };
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
}

// The owner of the entry at `real`, a path without links.
function entryOwner(real) {
  var entry = openEntry(real);
  fs.closeSync(entry.fd);
  return entry.uid;
}

// Why the folder above a link does not let it be followed, or undefined.
// `keepers` are uid 0 and the console's own account.
function folderRefusal(folder, keepers, ownerUid) {
  var st;
  try {
    st = fs.lstatSync(folder);
  } catch (e) {
    return "whose owner cannot be read";
  }
  if (keepers.indexOf(st.uid) === -1) return st.uid === ownerUid ? undefined : "which belongs to another account";
  if ((st.mode & 0o022) && !(st.mode & 0o1000)) return "where other accounts may write";
}

// Why one of `links` is not followed for an entry owned by `ownerUid`.
// Undefined when all of them are.
function linkRefusal(links, ownerUid) {
  var keepers = [0, process.geteuid()];
  var foreign = links.find(function (link) { return link.uid !== ownerUid && keepers.indexOf(link.uid) === -1; });
  if (foreign) return "the link " + foreign.path + " belongs to another account";
  for (var i = 0; i < links.length; i++) {
    var folder = links[i].path;
    do {
      folder = path.dirname(folder);
      var why = folderRefusal(folder, keepers, ownerUid);
      if (why) return "the link " + links[i].path + " lies in " + folder + ", " + why;
    } while (folder !== path.dirname(folder));
  }
}

module.exports = {
  followLinks: followLinks,
  openEntry: openEntry,
  entryOwner: entryOwner,
  linkRefusal: linkRefusal,
};
