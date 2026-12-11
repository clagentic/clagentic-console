// instructions-diff.js — the line diff shown before an instruction file is saved.
//
// diffLines compares two texts line by line; collapseContext keeps a few lines
// around each change so a long file with one edit shows that edit.

// Above this many cells the middle of the diff is shown as one block removed and
// one added, rather than spending time on an exact match.
var MAX_CELLS = 250000;

function splitLines(text) {
  if (text === "") return [];
  var lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function lcsMiddle(a, b) {
  var n = a.length;
  var m = b.length;
  if (n * m > MAX_CELLS) {
    return a.map(function (t) { return { op: "del", text: t }; })
      .concat(b.map(function (t) { return { op: "add", text: t }; }));
  }
  var table = [];
  for (var i = 0; i <= n; i++) table.push(new Array(m + 1).fill(0));
  for (var x = n - 1; x >= 0; x--) {
    for (var y = m - 1; y >= 0; y--) {
      table[x][y] = a[x] === b[y] ? table[x + 1][y + 1] + 1 : Math.max(table[x + 1][y], table[x][y + 1]);
    }
  }
  var out = [];
  var p = 0;
  var q = 0;
  while (p < n && q < m) {
    if (a[p] === b[q]) { out.push({ op: "same", text: a[p] }); p++; q++; }
    else if (table[p + 1][q] >= table[p][q + 1]) { out.push({ op: "del", text: a[p] }); p++; }
    else { out.push({ op: "add", text: b[q] }); q++; }
  }
  while (p < n) out.push({ op: "del", text: a[p++] });
  while (q < m) out.push({ op: "add", text: b[q++] });
  return out;
}

/** [{ op: "same" | "del" | "add" | "note", text }] from `before` to `after`. */
export function diffLines(before, after) {
  var a = splitLines(before);
  var b = splitLines(after);
  var head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  var tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  var ops = a.slice(0, head).map(function (t) { return { op: "same", text: t }; });
  ops = ops.concat(lcsMiddle(a.slice(head, a.length - tail), b.slice(head, b.length - tail)));
  ops = ops.concat(a.slice(a.length - tail).map(function (t) { return { op: "same", text: t }; }));
  // Lines match yet the texts differ: only the end of the file did.
  if (before !== after && !hasChanges(ops)) ops.push({ op: "note", text: "Only the ending of the file changed" });
  return ops;
}

/** Whether the diff holds any change. */
export function hasChanges(ops) {
  return ops.some(function (o) { return o.op !== "same"; });
}

/** Unchanged runs longer than 2 * context become { op: "skip", count }. */
export function collapseContext(ops, context) {
  var keep = new Array(ops.length).fill(false);
  ops.forEach(function (o, i) {
    if (o.op === "same") return;
    for (var k = Math.max(0, i - context); k <= Math.min(ops.length - 1, i + context); k++) keep[k] = true;
  });
  var out = [];
  var skipped = 0;
  ops.forEach(function (o, i) {
    if (keep[i]) {
      if (skipped) { out.push({ op: "skip", count: skipped }); skipped = 0; }
      out.push(o);
    } else {
      skipped++;
    }
  });
  if (skipped) out.push({ op: "skip", count: skipped });
  return out;
}
