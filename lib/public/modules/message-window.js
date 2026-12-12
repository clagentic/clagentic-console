// message-window.js - bounds how many message nodes #messages keeps.
//
// A session only ever grew its pane: every message, tool card and system line
// stayed in layout, paint and memory for as long as the page lived. The window
// evicts the oldest nodes from the top when the user is at the bottom, and the
// history sentinel pages them back in from the server.
//
// The server pages by history index, so each node is filed under the index of
// the entry that began it (`data-hidx`, from the `_hidx` the server stamps on
// every recorded entry). Eviction lowers the page boundary to the first node
// kept; the next "load earlier" request then starts exactly there.
//
// No imports: app-rendering.js (which must not import app-header.js) and
// app-header.js both depend on this, and the planner stays testable on its own.

// The most message nodes #messages holds. There is no measurement harness in
// the repo, so the basis is reasoning: the server serves history in pages of
// HISTORY_PAGE_SIZE (100) entries, and a page renders to at most about one node
// per entry, so 600 nodes hold the opening replay plus several pages of
// scrolling up, while staying a few times below the thousands of nodes at which
// a long session slows down.
export var MESSAGE_NODE_CAP = 600;

// How far below the cap an eviction goes, so one eviction serves a page's worth
// of arrivals instead of running on every new node.
export var MESSAGE_EVICT_BATCH = 100;

// Overlays and the sentinel that live in #messages without being history.
var NON_MESSAGE_CLASSES = ["history-sentinel", "remote-cursor", "remote-cursor-offscreen", "remote-selection", "cursor-share-btn"];

function isMessageNode(el) {
  if (!el || !el.classList) return false;
  for (var i = 0; i < NON_MESSAGE_CLASSES.length; i++) {
    if (el.classList.contains(NON_MESSAGE_CLASSES[i])) return false;
  }
  return true;
}

// The history index of the entry being rendered. Set around each replayed or
// live message so a node added while rendering it is filed under that entry.
var currentHistoryIndex = null;

export function setCurrentHistoryIndex(index) {
  currentHistoryIndex = typeof index === "number" && index >= 0 ? index : null;
}

// Files a node under the entry being rendered. Never overwrites: the entry that
// began the node is the one that counts.
export function stampHistoryIndex(el) {
  if (currentHistoryIndex === null || !el || !el.dataset) return;
  if (el.dataset.hidx === undefined) el.dataset.hidx = String(currentHistoryIndex);
}

// A page stitched into the top node moves where that node begins.
export function lowerHistoryIndex(el, index) {
  if (!el || !el.dataset || typeof index !== "number") return;
  var have = el.dataset.hidx === undefined ? NaN : parseInt(el.dataset.hidx, 10);
  if (isNaN(have) || index < have) el.dataset.hidx = String(index);
}

function historyIndexOf(el) {
  if (!el.dataset || el.dataset.hidx === undefined) return NaN;
  return parseInt(el.dataset.hidx, 10);
}

// Decides what to evict. Returns null when nothing should go, else
//   { remove: [nodes oldest first], keep: first node kept, boundary: its index }.
//
// The cut is the first node at or past the count to drop that paging can resume
// from without a gap or a duplicate: it carries an index, every node dropped
// before it began at a lower index, and no node kept began at a lower one. A
// node that is pinned (still live, or held at the bottom) is never dropped.
export function planEviction(messagesEl, isPinned, cap, batch) {
  var nodes = [];
  var kids = messagesEl.children;
  for (var i = 0; i < kids.length; i++) {
    if (isMessageNode(kids[i])) nodes.push(kids[i]);
  }
  if (nodes.length <= cap) return null;

  var indices = nodes.map(historyIndexOf);
  // suffixMin[i]: the lowest index among nodes after i.
  var suffixMin = new Array(nodes.length);
  var low = Infinity;
  for (var j = nodes.length - 1; j >= 0; j--) {
    suffixMin[j] = low;
    if (!isNaN(indices[j]) && indices[j] < low) low = indices[j];
  }

  var wanted = nodes.length - Math.max(0, cap - batch);
  var highBefore = -1;
  var cut = -1;
  for (var k = 0; k < nodes.length; k++) {
    if (k >= wanted && !isNaN(indices[k]) && indices[k] > highBefore && indices[k] <= suffixMin[k]) {
      cut = k;
      break;
    }
    if (isPinned(nodes[k])) return null;
    if (!isNaN(indices[k]) && indices[k] > highBefore) highBefore = indices[k];
  }
  if (cut === -1) return null;
  return { remove: nodes.slice(0, cut), keep: nodes[cut], boundary: indices[cut] };
}

// app-header.js owns the sentinel, so it registers the trim and the rendering
// path asks for one through here.
var trimHandler = null;

export function setTrimHandler(fn) { trimHandler = fn; }

export function requestTrim() {
  if (trimHandler) trimHandler();
}
