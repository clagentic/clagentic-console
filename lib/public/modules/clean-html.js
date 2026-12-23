// clean-html.js - the one place where HTML the console did not write itself is
// cleaned before it goes into the page. No other module calls the cleaning
// library.
//
// Content is cleaned by lists of what is kept: an element or attribute that is
// not named here is removed.

var CONTENT_TAGS = [
  "a", "abbr", "b", "blockquote", "br", "caption", "code", "col", "colgroup",
  "dd", "del", "details", "dfn", "div", "dl", "dt", "em", "figcaption",
  "figure", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "img", "input",
  "ins", "kbd", "li", "mark", "ol", "p", "picture", "pre", "q", "rp", "rt",
  "ruby", "s", "samp", "small", "source", "span", "strike", "strong", "sub",
  "summary", "sup", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "u",
  "ul", "var", "wbr"
];

// No style, id or name, and no data-* or aria-*: the page's own styles and
// scripts find their elements by those.
var CONTENT_ATTRS = [
  "align", "alt", "checked", "class", "colspan", "dir", "disabled", "height",
  "href", "lang", "media", "open", "reversed", "rowspan", "sizes", "src",
  "srcset", "start", "title", "type", "valign", "width"
];

function library() {
  var lib = typeof DOMPurify === "undefined" ? null : DOMPurify;
  // An unsupported browser gets its input back unchanged from the library, so
  // it counts as not loaded.
  if (!lib || typeof lib.sanitize !== "function" || lib.isSupported === false) {
    throw new Error("DOMPurify is not loaded: HTML from outside the console cannot be shown");
  }
  return lib;
}

// Whether following a link leaves the console. mailto opens no page.
function leadsElsewhere(href) {
  var url;
  try {
    url = new URL(href, document.baseURI);
  } catch (e) {
    // An address that cannot be resolved is not known to be the console's.
    return true;
  }
  if (url.protocol === "mailto:") return false;
  if (url.protocol === "http:" || url.protocol === "https:") return url.origin !== window.location.origin;
  return true;
}

// A link to another site opens in a new tab without a way back; every other
// link stays in this one.
function setLinkTargets(body) {
  body.querySelectorAll("a[href]").forEach(function (link) {
    if (!leadsElsewhere(link.getAttribute("href"))) return;
    link.setAttribute("target", "_blank");
    link.setAttribute("rel", "noopener noreferrer");
  });
}

// The only form control Markdown writes is a task list's box, which is read-only.
function keepTaskBoxesOnly(body) {
  body.querySelectorAll("input").forEach(function (input) {
    if ((input.getAttribute("type") || "").toLowerCase() !== "checkbox") {
      input.remove();
    } else {
      input.setAttribute("disabled", "");
    }
  });
}

// The only classes kept are a code block's language, so content never takes a
// style the console's stylesheets give to its own elements.
function keepLanguageClassesOnly(body) {
  body.querySelectorAll("[class]").forEach(function (el) {
    var kept = el.tagName !== "CODE" ? [] : Array.from(el.classList).filter(function (name) {
      return name.indexOf("language-") === 0;
    });
    if (kept.length) el.setAttribute("class", kept.join(" "));
    else el.removeAttribute("class");
  });
}

// HTML of a reply, a file, a tool's output or a skill page.
export function cleanContentHtml(html) {
  // The result is adjusted here, on the returned tree, rather than by a hook on
  // the library object: a hook would also act on every other call.
  var body = library().sanitize(html, {
    ALLOWED_TAGS: CONTENT_TAGS,
    ALLOWED_ATTR: CONTENT_ATTRS,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    RETURN_DOM: true
  });
  keepTaskBoxesOnly(body);
  keepLanguageClassesOnly(body);
  setLinkTargets(body);
  return body.innerHTML;
}

// The SVG of a rendered diagram.
export function cleanDiagramSvg(svg) {
  return library().sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } });
}
