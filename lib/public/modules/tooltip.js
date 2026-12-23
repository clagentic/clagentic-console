// --- Global JS tooltip system ---
// Unified tooltip using [data-tip] attribute.
// Usage: initTooltips() auto-binds, converts [title] to [data-tip].
// Call registerTooltip(el, text) for dynamic elements, or
// setHtmlTooltip(el, html) for a tooltip the console's own code builds as HTML.

var tooltipEl = null;
var showTimer = null;
var SHOW_DELAY = 120;
var currentTarget = null;
// HTML tooltips are held here by element; an element gets one only through
// setHtmlTooltip.
var htmlTips = new WeakMap();

// The nearest element, from node upwards, that has a tooltip.
function findTipTarget(node) {
  for (var el = node; el && el.nodeType === 1; el = el.parentElement) {
    if (htmlTips.has(el) || el.hasAttribute("data-tip")) return el;
  }
  return null;
}

function initTooltips() {
  // Create singleton tooltip element
  tooltipEl = document.createElement("div");
  tooltipEl.className = "tooltip";
  document.body.appendChild(tooltipEl);

  // Convert existing title attributes to data-tip in target areas
  convertTitles();

  // Delegate hover events on document for elements with a tooltip
  document.addEventListener("mouseover", function (e) {
    var target = findTipTarget(e.target);
    if (!target) return;
    if (target === currentTarget) return; // already showing for this target
    scheduleShow(target);
  });

  document.addEventListener("mouseout", function (e) {
    var target = findTipTarget(e.target);
    if (!target) return;
    // Only hide if we're leaving the target entirely (not moving to a child)
    if (e.relatedTarget && target.contains(e.relatedTarget)) return;
    cancelShow();
    hideTooltip();
  });

  document.addEventListener("pointerdown", function () {
    cancelShow();
    hideTooltip();
  }, true);

  document.addEventListener("scroll", function () {
    cancelShow();
    hideTooltip();
  }, true);
}

function convertTitles() {
  var selectors = [
    "#top-bar [title]",
    ".title-bar-content [title]",
    "#input-area [title]",
  ];
  var els = document.querySelectorAll(selectors.join(", "));
  for (var i = 0; i < els.length; i++) {
    var el = els[i];
    if (!el.getAttribute("data-tip")) {
      el.setAttribute("data-tip", el.getAttribute("title"));
      el.removeAttribute("title");
    }
  }
}

function registerTooltip(el, text) {
  htmlTips.delete(el);
  el.setAttribute("data-tip", text);
  el.removeAttribute("title");
}

// html is written into the tooltip as it is: the caller escapes any text in it.
function setHtmlTooltip(el, html) {
  htmlTips.set(el, html);
  el.removeAttribute("data-tip");
  el.removeAttribute("title");
}

function scheduleShow(el) {
  cancelShow();
  showTimer = setTimeout(function () {
    showTooltipAt(el);
  }, SHOW_DELAY);
}

function cancelShow() {
  if (showTimer) {
    clearTimeout(showTimer);
    showTimer = null;
  }
}

function showTooltipAt(target) {
  if (!tooltipEl) return;
  // Suppress tooltip when an associated popover/picker is open
  var suppressSel = target.getAttribute("data-tip-suppress-when-open");
  if (suppressSel) {
    var openEl = document.querySelector(suppressSel);
    if (openEl && !openEl.classList.contains("hidden")) return;
  }
  var html = htmlTips.get(target);
  var text = target.getAttribute("data-tip");
  if (!html && !text) return;
  currentTarget = target;

  if (html) {
    tooltipEl.innerHTML = html;
    tooltipEl.classList.add("multi-line");
    // Render any lucide icons inside the tooltip
    if (typeof window !== "undefined" && window.lucide && window.lucide.createIcons) {
      window.lucide.createIcons({ icons: window.lucide.icons, nameAttr: "data-lucide", root: tooltipEl });
    }
  } else {
    tooltipEl.textContent = text;
    if (text.indexOf("\n") !== -1) {
      tooltipEl.classList.add("multi-line");
    } else {
      tooltipEl.classList.remove("multi-line");
    }
  }
  tooltipEl.style.top = "-9999px";
  tooltipEl.style.left = "0";
  tooltipEl.style.right = "";
  tooltipEl.classList.add("visible");

  // Position after layout
  var tipW = tooltipEl.offsetWidth;
  var tipH = tooltipEl.offsetHeight;
  var rect = target.getBoundingClientRect();
  var gap = 8;
  var winW = window.innerWidth;
  var winH = window.innerHeight;

  // Prefer bottom, fallback to top
  var top = rect.bottom + gap;
  if (top + tipH > winH - 8) {
    top = rect.top - tipH - gap;
  }

  // Center horizontally, clamp to viewport
  var centerX = rect.left + rect.width / 2;
  var left = centerX - tipW / 2;
  if (left + tipW > winW - 8) {
    tooltipEl.style.left = "";
    tooltipEl.style.right = "8px";
  } else {
    tooltipEl.style.left = Math.max(8, left) + "px";
    tooltipEl.style.right = "";
  }
  tooltipEl.style.top = top + "px";
}

function hideTooltip() {
  if (tooltipEl) {
    tooltipEl.classList.remove("visible");
  }
  currentTarget = null;
}

export { initTooltips, registerTooltip, setHtmlTooltip };
