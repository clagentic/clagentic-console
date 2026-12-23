// Where a path really is, and which links on the way to it are followed.
//
// A link is followed when it belongs to uid 0, to the console's own account or
// to the owner of what the path leads to. Git for a project and the access
// grants of os-users mode both go by this rule.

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

// The first of `links` that is not followed for an entry owned by `ownerUid`.
// Undefined when all of them are.
function foreignLink(links, ownerUid) {
  var trusted = [0, process.geteuid(), ownerUid];
  return links.find(function (link) { return trusted.indexOf(link.uid) === -1; });
}

module.exports = {
  followLinks: followLinks,
  openEntry: openEntry,
  entryOwner: entryOwner,
  foreignLink: foreignLink,
};
