"use strict";
// Test helper, not a test file: the hand-built DOM (fake-dom-prompt-cards.js) does
// not parse markup, but the tray's rows and the banners are drawn from html
// strings. HtmlElement is a fake element that parses what it is given into
// children, and the two prototype patches below give every fake element a
// `closest` and a click that carries what a browser's does (the target and a
// stopPropagation).

var dom = require("../fake-dom-prompt-cards");

var FakeElement = dom.FakeElement;

function decode(s) { return s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"'); }

class HtmlElement extends FakeElement {
  get innerHTML() { return this._html || ""; }
  set innerHTML(v) {
    this._children = [];
    this._text = "";
    this._html = String(v);
    var self = this;
    parseHtml(this._html).forEach(function (c) { self.appendChild(c); });
  }
}

function parseHtml(html) {
  var root = new HtmlElement("div");
  var open = [root];
  var VOID = { img: true, br: true, input: true };
  var re = /<(\/?)([a-zA-Z][\w-]*)((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/g;
  var m;
  while ((m = re.exec(html))) {
    var top = open[open.length - 1];
    if (m[5] !== undefined) { top._text += decode(m[5]); continue; }
    if (m[1]) { if (!VOID[m[2]]) open.pop(); continue; }
    var el = new HtmlElement(m[2]);
    var attrRe = /([\w:-]+)(?:="([^"]*)")?/g;
    var a;
    while ((a = attrRe.exec(m[3]))) {
      var value = a[2] === undefined ? "" : decode(a[2]);
      if (a[1] === "class") el.className = value;
      else el.setAttribute(a[1], value);
    }
    top.appendChild(el);
    if (!VOID[m[2]] && !m[4]) open.push(el);
  }
  return root._children;
}

// The one position the page's modules use.
FakeElement.prototype.insertAdjacentHTML = function (position, html) {
  if (position !== "beforeend") throw new Error("insertAdjacentHTML: only beforeend is faked, got " + position);
  var self = this;
  parseHtml(String(html)).forEach(function (c) { self.appendChild(c); });
};

FakeElement.prototype.closest = function (tag) {
  for (var n = this; n; n = n._parent) if (n.tagName === tag.toUpperCase()) return n;
  return null;
};

FakeElement.prototype.click = function () {
  if (this.disabled) return;
  var self = this;
  (this._listeners.click || []).slice().forEach(function (fn) { fn({ target: self, stopPropagation: function () {} }); });
};

module.exports = { HtmlElement: HtmlElement, parseHtml: parseHtml };
