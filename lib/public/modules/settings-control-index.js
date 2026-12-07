// settings-control-index.js — the controls inside the Server Settings sections,
// read from the rendered markup for the Cmd+K palette. Nothing here is a second
// list: a control is a .settings-label in a .server-settings-section, its name is
// the label text, and extra search terms come from a data-keywords attribute on
// the label or on an element around it.

var FLASH_CLASS = "settings-control-flash";
var FLASH_MS = 1600;

function isAdminOnly(el, stopAt) {
  for (var n = el; n && n !== stopAt.parentNode; n = n.parentNode) {
    if (n.classList && n.classList.contains("settings-admin-only")) return true;
  }
  return false;
}

function keywordsFor(label, section) {
  var words = [];
  for (var n = label; n && n !== section.parentNode; n = n.parentNode) {
    var kw = n.getAttribute && n.getAttribute("data-keywords");
    if (kw) words.push(kw);
  }
  return words.join(" ");
}

// One entry per labelled control, in document order. `root` is the settings
// panel element (or any ancestor of its sections).
export function buildControlIndex(root) {
  var entries = [];
  var sections = root.querySelectorAll(".server-settings-section");
  for (var i = 0; i < sections.length; i++) {
    var section = sections[i];
    var name = section.dataset && section.dataset.section;
    if (!name) continue;
    var labels = section.querySelectorAll(".settings-label");
    for (var j = 0; j < labels.length; j++) {
      var label = labels[j];
      var text = (label.textContent || "").replace(/\s+/g, " ").trim();
      if (!text) continue;
      entries.push({
        section: name,
        label: text,
        keywords: keywordsFor(label, section),
        // A label that names its input points the palette at the input itself.
        forId: label.getAttribute("for") || null,
        el: label,
        adminOnly: isAdminOnly(label, section),
      });
    }
  }
  return entries;
}

// Every word of the query must appear in the control's label or keywords.
// Admin-only controls are left out for a non-admin, as the panel hides them.
export function findControls(entries, query, isAdmin) {
  var words = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  var found = [];
  for (var i = 0; i < entries.length; i++) {
    var e = entries[i];
    if (e.adminOnly && !isAdmin) continue;
    var hay = (e.label + " " + e.keywords).toLowerCase();
    var all = true;
    for (var w = 0; w < words.length; w++) {
      if (hay.indexOf(words[w]) === -1) { all = false; break; }
    }
    if (all) found.push(e);
  }
  return found;
}

// Opens the control's section, then brings the control into view and marks it
// for a moment. `doc` is the document that holds the control's id.
export function openControl(entry, switchSection, doc) {
  switchSection(entry.section);
  var target = (entry.forId && doc.getElementById(entry.forId)) || entry.el;
  if (target.scrollIntoView) target.scrollIntoView({ block: "center" });
  if (target.classList) {
    target.classList.add(FLASH_CLASS);
    var timer = setTimeout(function () { target.classList.remove(FLASH_CLASS); }, FLASH_MS);
    // Node (the tests) must not wait on the mark; browsers return a number.
    if (timer && timer.unref) timer.unref();
  }
  return target;
}
