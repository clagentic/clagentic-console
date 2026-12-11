"use strict";

// A #messages stand-in for the shared fake DOM (fake-browser-globals.js): it
// keeps its children in order and links each one to its siblings and parent, so
// code that inserts, removes and walks the message list behaves as in a browser.
// `base` is the inert element the shared fake returns for #messages.
function makeMessagesEl(base) {
  var list = Object.create(base);
  var kids = [];
  function link(c) {
    Object.defineProperty(c, "parentNode", { configurable: true, get: function () { return kids.indexOf(c) === -1 ? null : list; } });
    Object.defineProperty(c, "isConnected", { configurable: true, get: function () { return kids.indexOf(c) !== -1; } });
    Object.defineProperty(c, "previousSibling", { configurable: true, get: function () { return kids[kids.indexOf(c) - 1] || null; } });
    Object.defineProperty(c, "nextSibling", { configurable: true, get: function () { return kids[kids.indexOf(c) + 1] || null; } });
    Object.defineProperty(c, "nextElementSibling", { configurable: true, get: function () { return kids[kids.indexOf(c) + 1] || null; } });
    c.remove = function () { detach(c); };
  }
  function detach(c) { var at = kids.indexOf(c); if (at !== -1) kids.splice(at, 1); }
  list.children = kids;
  list.appendChild = function (c) { detach(c); kids.push(c); link(c); return c; };
  list.insertBefore = function (c, ref) {
    detach(c);
    var at = ref ? kids.indexOf(ref) : -1;
    kids.splice(at === -1 ? kids.length : at, 0, c);
    link(c);
    return c;
  };
  // The history sentinel is the only #messages child the code looks up by class.
  list.querySelector = function (sel) {
    var cls = sel.charAt(0) === "." ? sel.slice(1) : null;
    return kids.filter(function (k) { return String(k.className || "").split(/\s+/).indexOf(cls) !== -1; })[0] || null;
  };
  Object.defineProperty(list, "firstChild", { get: function () { return kids[0] || null; } });
  Object.defineProperty(list, "firstElementChild", { get: function () { return kids[0] || null; } });
  Object.defineProperty(list, "lastChild", { get: function () { return kids[kids.length - 1] || null; } });
  Object.defineProperty(list, "lastElementChild", { get: function () { return kids[kids.length - 1] || null; } });
  Object.defineProperty(list, "innerHTML", { get: function () { return ""; }, set: function () { kids.length = 0; } });
  return list;
}

module.exports = { makeMessagesEl: makeMessagesEl };
