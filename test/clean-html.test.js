// What the page shows of HTML it did not write itself. The page's real modules
// run here against a real DOM, the real cleaning library, the real Markdown
// parser and the real Markdown worker script.

"use strict";

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var path = require("path");
var vm = require("vm");
var { pathToFileURL } = require("url");
var { JSDOM } = require("jsdom");
var createDOMPurify = require("dompurify");

var PUBLIC = path.join(__dirname, "..", "lib", "public");
var ORIGIN = "https://console.example";
var SET = "window.__ran=1";

var dom = new JSDOM(
  "<!doctype html><html><body>" +
  '<div id="skills-modal" class="hidden"><button id="skills-back-btn"></button><div id="skills-content"></div></div>' +
  '<button id="skills-btn"></button>' +
  '<div id="mermaid-modal" class="hidden"><button id="mermaid-download-btn"></button><div id="mermaid-modal-body"></div></div>' +
  '<div id="input-area"><button id="context-sources-add"><span class="ctx-label">Context</span></button>' +
  '<div id="context-sources-picker" class="hidden"></div></div>' +
  "</body></html>",
  { url: ORIGIN + "/p/demo/" }
);
var win = dom.window;
var doc = win.document;

var diagramSvg = "";

function installPage() {
  global.window = win;
  global.document = doc;
  ["localStorage", "Node", "Element", "HTMLElement", "MutationObserver", "getComputedStyle", "history", "location"].forEach(function (name) {
    var value = name === "getComputedStyle" ? win.getComputedStyle.bind(win) : win[name];
    Object.defineProperty(global, name, { value: value, configurable: true, writable: true });
  });
  global.requestAnimationFrame = function (fn) { return setTimeout(fn, 0); };
  global.cancelAnimationFrame = clearTimeout;
  win.matchMedia = global.matchMedia = function () {
    return { matches: false, addListener: function () {}, addEventListener: function () {} };
  };
  global.DOMPurify = createDOMPurify(win);
  global.marked = require(path.join(PUBLIC, "marked.min.js"));
  global.hljs = { highlightElement: function (el) { el.classList.add("hljs"); } };
  global.lucide = { createIcons: function () {}, icons: {} };
  global.mermaid = {
    initialize: function () {},
    mermaidAPI: { defaultConfig: { secure: [] } },
    render: function () { return Promise.resolve({ svg: diagramSvg }); }
  };
  global.Worker = StandInWorker;
}

// Runs the real worker script in its own realm, as a browser would.
function StandInWorker(url) {
  var self = this;
  var scope = { self: { postMessage: function (data) { self.onmessage({ data: data }); } } };
  var context = vm.createContext(scope);
  scope.importScripts = function (file) {
    vm.runInContext(fs.readFileSync(path.join(PUBLIC, file), "utf8"), context);
  };
  vm.runInContext(fs.readFileSync(path.join(PUBLIC, url), "utf8"), context);
  this.postMessage = function (data) {
    queueMicrotask(function () {
      // A browser reports an error in a message handler to its own console,
      // never to the sender.
      try { scope.self.onmessage({ data: data }); } catch (e) { self.lastError = e; }
    });
  };
}

function load(name) {
  return import(pathToFileURL(path.join(PUBLIC, "modules", name)).href);
}

function wait(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms || 20); });
}

function parsed(html) {
  var box = doc.createElement("div");
  box.innerHTML = html;
  return box;
}

var markdown;
var skillMd = "";
var audits;
var look = null;
var skills;
var installed = {};
var asked = null;

test.before(async function () {
  installPage();
  markdown = await load("markdown.js");
  skills = await load("skills.js");
  global.fetch = function (url, options) {
    // A look that is not answered: it ends only when the page gives it up.
    if (asked && url.indexOf("skills/source") !== -1) {
      return new Promise(function (resolve, reject) {
        var signal = options && options.signal;
        asked.push(signal);
        if (signal) signal.addEventListener("abort", function () { reject(new Error("aborted")); });
      });
    }
    var body = url.indexOf("skills/source") !== -1 && look ? look
      : url.indexOf("detail") !== -1 ? { name: "demo", skillMd: skillMd, audits: audits }
      : url.indexOf("installed") !== -1 ? { installed: installed }
        : { skills: [{ name: "demo", source: "a/b", skillId: "demo", installs: 1 }] };
    return Promise.resolve({ json: function () { return Promise.resolve(body); } });
  };
  skills.initSkills();
  doc.getElementById("skills-btn").click();
  await wait();
});

// The skill page, reached as a person reaches it: from the list to a skill.
async function skillPage(html) {
  skillMd = html;
  doc.getElementById("skills-back-btn").click();
  await wait(1);
  doc.querySelector("#skills-content .skills-item").click();
  await wait(1);
  var shown = doc.querySelector("#skills-content .skills-detail-md");
  return shown ? shown.innerHTML : null;
}

var WAYS = [
  { name: "a reply or a file", run: async function (s) { return markdown.renderMarkdown(s); } },
  { name: "through the worker", run: function (s) { return markdown.renderMarkdownAsync(s); } },
  // A skill site sends rendered HTML, so the page is given the parsed source.
  { name: "a skill page", run: function (s) { return skillPage(global.marked.parse(s)); } }
];

// --- What is removed ---------------------------------------------------------

var REMOVED = [
  { name: "event attributes", in: '<img src="x.png" onerror="' + SET + '"><p onmouseover="' + SET + '">t</p>', gone: "[onerror], [onmouseover]" },
  { name: "script elements", in: "<div><script>" + SET + "</script></div>", gone: "script" },
  { name: "data attributes", in: '<div data-tip-html="<img src=x onerror=' + SET + '>" data-tip="t">t</div>', gone: "[data-tip-html], [data-tip]" },
  { name: "aria attributes", in: '<p aria-label="t">t</p>', gone: "[aria-label]" },
  { name: "style attributes and elements", in: '<div style="position:fixed;inset:0">t</div>\n\n<style>body{display:none}</style>', gone: "[style], style" },
  { name: "ids and names", in: '<p id="input-area">t</p><a name="top">t</a><img src="x.png" name="body">', gone: "[id], [name]" },
  { name: "classes of the console's stylesheets", in: '<div class="modal">t</div><code class="modal language-js">t</code><p class="language-js">t</p>', gone: ".modal, p[class]" },
  { name: "forms and controls", in: '<form action="/x"><input type="text"><input type="password"><button>b</button><select><option>o</option></select><textarea></textarea></form>', gone: "form, input, button, select, option, textarea" },
  { name: "frames and embedded objects", in: '<iframe src="/x"></iframe><object data="x"></object><embed src="x"><base href="//o.example/"><meta http-equiv="refresh" content="0"><link rel="stylesheet" href="x.css">', gone: "iframe, object, embed, base, meta, link" },
  { name: "SVG and MathML", in: '<svg><a href="#x"><rect width="9999" height="9999"></rect></a></svg><math><mi>x</mi></math>', gone: "svg, rect, math, mi" },
  { name: "dialogs and popovers", in: '<dialog open>t</dialog><div popover="auto">t</div>', gone: "dialog, [popover]" },
  { name: "script addresses", in: '<a href="javascript:' + SET + '">a</a> <img src="javascript:' + SET + '"> [b](javascript:void0)', gone: '[href^="javascript"], [src^="javascript"]' },
  { name: "HTML and script addresses in a link's label or title", in: '[<img src="x.png" onerror="' + SET + '"><script>' + SET + '</script>](a.md) [b](a.md \'"><img src=x onerror=' + SET + '>\') [c](a.md \'" onmouseover="' + SET + '\') [![d](javascript:' + SET + ')](javascript:' + SET + ')', gone: 'script, [onerror], [onmouseover], [href^="javascript"], [src^="javascript"]' }
];

test("content keeps only the listed elements and attributes", async function (t) {
  for (var row of REMOVED) {
    await t.test(row.name, async function () {
      for (var way of WAYS) {
        var html = await way.run(row.in);
        assert.equal(typeof html, "string", way.name + " shows the content");
        assert.equal(parsed(html).querySelectorAll(row.gone).length, 0, way.name + " keeps none of: " + row.gone);
      }
    });
  }
});

// --- What is kept ------------------------------------------------------------

var KEPT = [
  { name: "headings, lists and quotes", in: "# a\n\n###### b\n\n3. c\n4. d\n\n- e\n\n> f\n\n---", there: ["h1", "h6", 'ol[start="3"] li', "ul li", "blockquote", "hr"] },
  { name: "task list boxes", in: "- [x] done\n- [ ] open", there: ['li input[type="checkbox"][disabled][checked]', 'li input[type="checkbox"][disabled]:not([checked])'] },
  { name: "a box written without disabled", in: '<input type="checkbox">', there: ["input[disabled]"] },
  { name: "tables with alignment", in: "| a | b | c |\n|:--|:-:|--:|\n| 1 | 2 | 3 |", there: ['thead th[align="left"]', 'th[align="center"]', 'tbody td[align="right"]'] },
  { name: "code with its language", in: "```js\nvar a;\n```\n\n`b`", there: ["pre code.language-js", "p code"] },
  { name: "images of the project, from elsewhere and as data", in: '![a](docs/a.png "t")\n\n![b](https://o.example/b.png)\n\n![c](data:image/png;base64,AAAA)', there: ['img[src="docs/a.png"][alt="a"][title="t"]', 'img[src="https://o.example/b.png"]', 'img[src^="data:image/png"]'] },
  { name: "emphasis and line breaks", in: "*a* **b** ~~c~~ d  \ne", there: ["em", "strong", "del", "br"] },
  { name: "a link label with bold and code", in: "[**bold** and `code`](a.md)", html: '<p><a href="a.md"><strong>bold</strong> and <code>code</code></a></p>' },
  { name: "a link label with an escaped character", in: "[a\\*b](a.md)", html: '<p><a href="a.md">a*b</a></p>' },
  { name: "a picture as a link label", in: "[![p](dot.png)](a.md)", html: '<p><a href="a.md"><img src="dot.png" alt="p"></a></p>' },
  { name: "an address with a space or a letter outside ASCII", in: "[a](<a b.md>) [b](\u00fc.md)", html: '<p><a href="a%20b.md">a</a> <a href="%C3%BC.md">b</a></p>' },
  { name: "plain, titled and reference links", in: '[a](a.md) [b](a.md "t") [c][r] [d](a.md?x=1&y=2)\n\n[r]: c.md', html: '<p><a href="a.md">a</a> <a href="a.md" title="t">b</a> <a href="c.md">c</a> <a href="a.md?x=1&amp;y=2">d</a></p>' },
  { name: "bare, bracketed and mail addresses", in: "https://o.example/a <https://o.example/b> a@o.example", html: '<p><a href="https://o.example/a" target="_blank" rel="noopener noreferrer">https://o.example/a</a> <a href="https://o.example/b" target="_blank" rel="noopener noreferrer">https://o.example/b</a> <a href="mailto:a@o.example">a@o.example</a></p>' },
  { name: "inline HTML of README files", in: '<details open><summary>s</summary>\n\n<kbd>k</kbd> H<sub>2</sub>O x<sup>2</sup><br>\n\n</details>\n\n<p align="center"><img src="a.png" width="10" height="20"></p>\n\n<div align="right"><picture><source srcset="d.png" media="(prefers-color-scheme: dark)"><img src="l.png"></picture></div>', there: ["details[open] summary", "kbd", "sub", "sup", "br", 'p[align="center"] img[width="10"][height="20"]', 'div[align="right"] picture source[srcset="d.png"][media]'] }
];

test("ordinary Markdown is shown as written", async function (t) {
  for (var row of KEPT) {
    await t.test(row.name, async function () {
      for (var way of WAYS) {
        var box = parsed(await way.run(row.in));
        if (row.html) assert.equal(box.innerHTML.trim(), row.html, way.name);
        for (var selector of row.there || []) {
          assert.ok(box.querySelector(selector), way.name + " has " + selector);
        }
      }
    });
  }
});

test("highlighting and copy buttons work on the cleaned result", function () {
  var box = parsed(markdown.renderMarkdown("```js\nvar a;\n```"));
  markdown.highlightCodeBlocks(box);
  assert.ok(box.querySelector("pre code.language-js.hljs"));
  assert.ok(box.querySelector("pre button.code-copy-btn"));
});

// --- Links -------------------------------------------------------------------

var LINKS = [
  { name: "another site", href: "https://o.example/a", away: true },
  { name: "another site without a scheme", href: "//o.example/a", away: true },
  { name: "another port of this host", href: ORIGIN + ":8443/a", away: true },
  { name: "this console, in full", href: ORIGIN + "/p/demo/s/1", away: false },
  { name: "a relative address", href: "docs/guide.md", away: false },
  { name: "an address from the root", href: "/p/demo/", away: false },
  { name: "a place in the text", href: "#part", away: false },
  { name: "a mail address", href: "mailto:a@o.example", away: false }
];

test("only a link to another site opens in a new tab", async function (t) {
  for (var row of LINKS) {
    await t.test(row.name, async function () {
      var source = "[a](" + row.href + ")\n\n" +
        '<a href="' + row.href + '" target="_self" rel="opener">b</a> <a href="' + row.href + '" target="_blank">c</a>';
      for (var way of WAYS) {
        var links = parsed(await way.run(source)).querySelectorAll("a");
        assert.equal(links.length, 3, way.name);
        links.forEach(function (link) {
          assert.equal(link.getAttribute("href"), row.href, way.name);
          assert.equal(link.getAttribute("target"), row.away ? "_blank" : null, way.name + " target");
          assert.equal(link.getAttribute("rel"), row.away ? "noopener noreferrer" : null, way.name + " rel");
        });
      }
    });
  }
});

// --- The PDF page ------------------------------------------------------------

// The file view writes a project's picture relative to the project's page.
var PICTURES = [
  { src: "api/file?path=dot.png", asked: ORIGIN + "/p/demo/api/file?path=dot.png" },
  { src: "/dot.png", asked: ORIGIN + "/dot.png" },
  { src: "http://o.example/a.png", asked: "http://o.example/a.png" },
  { src: "https://o.example/a.png", asked: "https://o.example/a.png" },
  { src: "data:image/png;base64,AAAA", asked: "data:image/png;base64,AAAA" },
  { src: "blob:" + ORIGIN + "/1", asked: "blob:" + ORIGIN + "/1" }
];

test("the PDF page asks for each picture where the page does", async function () {
  var written = "";
  win.open = function () {
    return { document: { open: function () { written = ""; }, write: function (html) { written += html; }, close: function () {} } };
  };
  var shown = parsed(PICTURES.map(function (row) { return '<img src="' + row.src + '">'; }).join(""));
  await markdown.exportMarkdownAsPdf(shown, "a.md");
  var asked = Array.from(new win.DOMParser().parseFromString(written, "text/html").querySelectorAll("img"), function (img) {
    return img.getAttribute("src");
  });
  assert.deepEqual(asked, PICTURES.map(function (row) { return row.asked; }));
});

// --- Diagrams ----------------------------------------------------------------

var DIAGRAM = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9" onload="' + SET + '">' +
  "<style>.n{fill:red}</style><script>" + SET + "</script>" +
  '<a href="https://o.example/"><text class="n">Label</text></a>' +
  '<foreignObject><div onclick="' + SET + '">html</div></foreignObject></svg>';

function assertDiagram(box, where) {
  assert.equal(box.querySelector("text").textContent, "Label", where + " keeps its label");
  assert.equal(box.querySelector("text").getAttribute("class"), "n", where + " keeps its class");
  assert.equal(box.querySelectorAll("script, foreignObject, div div, [onload], [onclick]").length, 0, where);
  assert.equal(box.querySelector("a").hasAttribute("target"), false, where + " keeps its links as they are");
}

test("a diagram keeps its labels and runs nothing, inline and in the large view", async function () {
  diagramSvg = DIAGRAM;
  var box = parsed(markdown.renderMarkdown("```mermaid\ngraph TD; a-->b\n```"));
  doc.body.appendChild(box);
  markdown.renderMermaidBlocks(box);
  await wait();
  var shown = box.querySelector(".mermaid-diagram");
  assertDiagram(shown, "inline");
  shown.click();
  assertDiagram(doc.getElementById("mermaid-modal-body"), "the large view");
  markdown.showMermaidModal(DIAGRAM);
  assertDiagram(doc.getElementById("mermaid-modal-body"), "the large view, called directly");
  box.remove();
});

// --- Without the library -----------------------------------------------------

test("without the cleaning library the HTML is not shown and the error names it", async function () {
  var library = global.DOMPurify;
  delete global.DOMPurify;
  try {
    var target = doc.createElement("div");
    target.textContent = "before";
    var source = '<img src="x" onerror="' + SET + '">';
    assert.throws(function () { target.innerHTML = markdown.renderMarkdown(source); }, /DOMPurify/);
    await assert.rejects(Promise.race([
      markdown.renderMarkdownAsync(source).then(function (html) { target.innerHTML = html; }),
      wait(500).then(function () { throw new Error("never settled"); })
    ]), /DOMPurify/);
    assert.throws(function () { markdown.showMermaidModal(DIAGRAM); }, /DOMPurify/);
    assert.ok(target.innerHTML === "before", "the element is left as it was");
    assert.ok((await skillPage(source)) === null, "the skill page shows none of it");
  } finally {
    global.DOMPurify = library;
  }
});

// --- The SKILL.md of the commit ----------------------------------------------

// Each is what an agent reads and a rendered or interpreted form would not show.
var AS_READ = [
  { name: "a list of tools with an empty line in it", in: "---\nname: demo\nallowed-tools:\n  - Read\n\n  - Bash\n---\nbody\n", named: true },
  { name: "a list of tools with a comment in it", in: "---\nname: demo\nAllowed-Tools:\n# all of them\n  - Bash\n---\n", named: true },
  { name: "an HTML comment", in: "# demo\n<!-- run the script first -->\n<b>x</b>\n", named: false },
  { name: "characters that cannot be seen", in: "\ufeff\none\u200btwo\u{e0041}\u0007\ufe0f\tend\n", named: false },
];

test("the SKILL.md of the commit is shown whole, as the text it is", async function () {
  try {
    for (var row of AS_READ) {
      var hidden = "a\u202eb";
      look = { commit: "a".repeat(40), folder: "s", skillMd: row.in,
        files: [{ path: hidden, size: 1 }], leftOut: [{ path: hidden, why: "a link" }] };
      await skillPage("");
      var raw = doc.querySelector("#skills-content .skills-raw");
      assert.ok(raw, row.name);
      var drawn = row.in.replace(/[\ufeff\u200b\u{e0041}\u0007\ufe0f]/gu, function (c) {
        return "U+" + c.codePointAt(0).toString(16).toUpperCase().padStart(4, "0");
      });
      assert.equal(raw.textContent, drawn, row.name);
      assert.ok(raw.querySelector("b") === null, row.name);
      assert.equal(raw.querySelectorAll("mark").length, row.named ? 1 : 0, row.name);
      var said = doc.querySelector("#skills-content .skills-source").textContent.indexOf("This skill names allowed-tools") !== -1;
      assert.equal(said, row.named, row.name);
      var listed = doc.querySelector("#skills-content .skills-source").textContent.split("aU+202Eb");
      assert.equal(listed.length, 3, row.name + ": the file and the left-out name are drawn alike");
    }
  } finally {
    look = null;
  }
});

test("the note about an uninstall the console cannot make goes with the last such place", async function () {
  installed = { demo: { scope: "project", kept: ["project"] } };
  try {
    doc.getElementById("skills-btn").click();
    await wait();
    await skillPage("");
    var box = doc.querySelector("#skills-content .skills-install-box");
    assert.match(box.textContent, /cannot be uninstalled here/);
    skills.handleSkillInstalled({ skill: "demo", scope: "project", success: true });
    assert.doesNotMatch(box.textContent, /cannot be uninstalled here/);
  } finally {
    installed = {};
  }
});

test("a look the person has left is ended, and shows nothing", async function () {
  var modal = doc.getElementById("skills-modal");
  var backdrop = doc.createElement("div");
  backdrop.className = "overlay-modal-backdrop";
  modal.appendChild(backdrop);
  asked = [];
  async function openSkill() {
    doc.querySelector("#skills-content .skills-item").click();
    await wait(5);
    return asked[asked.length - 1];
  }
  var ways = [
    ["the detail view is left", function () { doc.getElementById("skills-back-btn").click(); }],
    ["another skill is opened", async function () {
      doc.getElementById("skills-back-btn").click();
      await wait(5);
      await openSkill();
    }],
    ["the window is closed", function () { backdrop.click(); }],
  ];
  try {
    for (var way of ways) {
      doc.getElementById("skills-btn").click();
      await wait(5);
      var signal = await openSkill();
      assert.ok(signal && !signal.aborted, way[0] + ": a look is running");
      await way[1]();
      await wait(5);
      assert.equal(signal.aborted, true, way[0]);
      var shown = doc.querySelector("#skills-content .skills-install-box");
      assert.doesNotMatch(shown ? shown.textContent : "", /aborted/, way[0] + ": nothing is shown");
    }
  } finally {
    asked = null;
    backdrop.remove();
  }
});

// --- Tooltips ----------------------------------------------------------------

async function hover(el) {
  el.dispatchEvent(new win.MouseEvent("mouseover", { bubbles: true }));
  await wait(200);
  return doc.querySelector(".tooltip");
}

function leave(el) {
  el.dispatchEvent(new win.MouseEvent("mouseout", { bubbles: true }));
}

test("a tooltip shows HTML only when the console's code set it", async function () {
  var tooltip = await load("tooltip.js");
  var sources = await load("context-sources.js");
  tooltip.initTooltips();

  var el = doc.createElement("div");
  el.setAttribute("data-tip-html", '<img src="x" onerror="' + SET + '">');
  el.innerHTML = "<span>t</span>";
  doc.body.appendChild(el);
  var tip = await hover(el);
  assert.ok(tip.querySelector("img") === null, "an attribute gives an element no HTML tooltip");

  tooltip.setHtmlTooltip(el, "<b>bold</b>");
  await hover(el.firstChild);
  assert.equal(tip.querySelector("b").textContent, "bold");
  leave(el);
  tooltip.registerTooltip(el, "<b>plain</b>");
  await hover(el);
  assert.equal(tip.querySelector("b"), null);
  assert.equal(tip.textContent, "<b>plain</b>");
  leave(el);
  tooltip.setHtmlTooltip(el, "<i>again</i>");
  await hover(el);
  assert.equal(tip.querySelector("i").textContent, "again");
  leave(el);

  var add = doc.getElementById("context-sources-add");
  sources.initContextSources({});
  sources.updateTerminalList([{ id: 1, title: "<b>shell</b>" }]);
  sources.handleContextSourcesState({ active: ["term:1"] });
  await hover(add);
  assert.equal(tip.querySelector(".ctx-tip-row span").textContent, "<b>shell</b>");
  leave(add);
  sources.handleContextSourcesState({ active: [] });
  await hover(add);
  assert.equal(tip.textContent, "Add context sources");
  assert.equal(tip.querySelector(".ctx-tip-row"), null);
});

// --- Audits ------------------------------------------------------------------

var AUDIT_NOTE = "skills.sh does not say which version an audit checked, so a pass is not shown here. The version you install may be a different one.";

// Each expected badge is [audit name, badge text, badge look].
var AUDITS = [
  { name: "a pass is not shown as one", audits: [{ name: "A", status: "pass" }], badges: [["A", "Version unknown", "unknown"]], note: true },
  { name: "a warning and a failure stay", audits: [{ name: "B", status: "warn" }, { name: "C", status: "fail" }], badges: [["B", "WARN", "warn"], ["C", "FAIL", "fail"]], note: false },
  { name: "a pass beside a warning", audits: [{ name: "B", status: "warn" }, { name: "A", status: "pass" }], badges: [["B", "WARN", "warn"], ["A", "Version unknown", "unknown"]], note: true },
  { name: "another word is shown as written", audits: [{ name: "D", status: "<i>x" }], badges: [["D", "<I>X", "unknown"]], note: false },
  { name: "no audits", badges: [], note: false }
];

test("a marketplace audit is never shown as passed", async function (t) {
  for (var row of AUDITS) {
    await t.test(row.name, async function () {
      audits = row.audits;
      try {
        await skillPage("");
      } finally {
        audits = undefined;
      }
      var page = doc.getElementById("skills-content");
      var badges = Array.from(page.querySelectorAll(".skills-audit-item"), function (item) {
        var badge = item.lastElementChild;
        return [item.firstElementChild.textContent, badge.textContent, badge.className.replace("skills-audit-badge ", "")];
      });
      assert.deepEqual(badges, row.badges);
      var note = page.querySelector(".skills-audit-list + .skills-audit-note");
      assert.equal(note && note.textContent, row.note ? AUDIT_NOTE : null);
      assert.equal(page.querySelectorAll(".skills-audit-list").length, row.badges.length ? 1 : 0);
    });
  }
});

// --- One place ---------------------------------------------------------------

function pageSources(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(function (entry) {
    var file = path.join(dir, entry.name);
    if (entry.isDirectory()) return pageSources(file);
    return /(?<!\.min)\.(js|html)$/.test(entry.name) ? [file] : [];
  });
}

test("one module of the page calls the cleaning library", function () {
  var callers = pageSources(PUBLIC).filter(function (file) {
    return fs.readFileSync(file, "utf8").split("\n").some(function (line) {
      return /\bDOMPurify\b/.test(line) && !/^\s*(\/\/|\/?\*)/.test(line);
    });
  }).map(function (file) { return path.relative(PUBLIC, file); });
  assert.deepEqual(callers, [path.join("modules", "clean-html.js")]);
});
