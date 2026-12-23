"use strict";
/**
 * scripts/generate-model-catalog.js, the release-time generator of the Claude
 * model list. The script is run as the release workflow runs it, from a copy
 * of its own tree; only its request for the page is answered by a local server.
 *
 * The page below is cut from the vendor's model-deprecations page: the row
 * markup is verbatim, the rows are written from data so that their order and
 * number can be varied.
 */

var test = require("node:test");
var assert = require("node:assert/strict");
var fs = require("fs");
var http = require("http");
var os = require("os");
var path = require("path");
var execFile = require("child_process").execFile;

var gen = require("../scripts/generate-model-catalog.js");
var modelCatalog = require("../lib/model-catalog");

var ROOT = path.join(__dirname, "..");
var PAGE_URL = "https://platform.claude.com/docs/en/about-claude/model-deprecations";

// ---------------------------------------------------------------------------
// Today's page
// ---------------------------------------------------------------------------

var MAIN = [
  ["claude-fable-5-2", "Active"], ["claude-mythos-5-2", "Active"],
  ["claude-fable-5-1", "Active"], ["claude-mythos-5-1", "Active"],
  ["claude-fable-5", "Active"], ["claude-mythos-5", "Active"],
  ["claude-mythos-preview", "Deprecated"],
  ["claude-opus-5-6", "Active"], ["claude-opus-5-5", "Active"], ["claude-opus-5", "Active"],
  ["claude-opus-4-8", "Active"], ["claude-opus-4-7", "Active"], ["claude-opus-4-6", "Active"],
  ["claude-opus-4-5-20251101", "Deprecated"],
  ["claude-opus-4-1-20250805", "Retired"], ["claude-opus-4-20250514", "Retired"],
  ["claude-sonnet-5-6", "Active"], ["claude-sonnet-5-5", "Active"], ["claude-sonnet-5", "Active"],
  ["claude-sonnet-4-6", "Active"],
  ["claude-sonnet-4-5-20250929", "Retired"], ["claude-sonnet-4-20250514", "Retired"],
  ["claude-3-7-sonnet-20250219", "Retired"],
  ["claude-haiku-5-5", "Active"], ["claude-haiku-4-5-20251001", "Active"],
  ["claude-3-5-haiku-20241022", "Retired"], ["claude-3-haiku-20240307", "Retired"],
];

// One entry per deprecation table: [retirement date, deprecated, replacements].
var HISTORY = [
  [["January 22, 2027", "claude-opus-4-5-20251101", ["claude-opus-5-6", "claude-opus-5-5"]]],
  [["November 30, 2026", "claude-sonnet-4-5-20250929", ["claude-sonnet-5-6"]]],
  [["August 5, 2026", "claude-opus-4-1-20250805", ["claude-opus-4-8"]]],
  [["June 15, 2026", "claude-sonnet-4-20250514", ["claude-sonnet-5-5"]],
    ["June 15, 2026", "claude-opus-4-20250514", ["claude-opus-4-8"]]],
  [["April 20, 2026", "claude-3-haiku-20240307", ["claude-haiku-4-5-20251001"]]],
  [["February 19, 2026", "claude-3-5-haiku-20241022", ["claude-haiku-4-5-20251001"]]],
  [["February 19, 2026", "claude-3-7-sonnet-20250219", ["claude-sonnet-5-5"]]],
  [["October 28, 2025", "claude-3-5-sonnet-20240620", ["claude-sonnet-5-5"]],
    ["October 28, 2025", "claude-3-5-sonnet-20241022", ["claude-sonnet-5-5"]]],
  [["January 5, 2026", "claude-3-opus-20240229", ["claude-opus-4-8"]]],
  [["July 21, 2025", "claude-2.0", ["claude-opus-4-8"]],
    ["July 21, 2025", "claude-2.1", ["claude-opus-4-8"]],
    ["July 21, 2025", "claude-3-sonnet-20240229", ["claude-sonnet-5-5"]]],
  [["November 6, 2024", "claude-1.0", ["claude-haiku-4-5-20251001"]],
    ["November 6, 2024", "claude-1.1", ["claude-haiku-4-5-20251001"]],
    ["November 6, 2024", "claude-1.2", ["claude-haiku-4-5-20251001"]],
    ["November 6, 2024", "claude-1.3", ["claude-haiku-4-5-20251001"]],
    ["November 6, 2024", "claude-instant-1.0", ["claude-haiku-4-5-20251001"]],
    ["November 6, 2024", "claude-instant-1.1", ["claude-haiku-4-5-20251001"]],
    ["November 6, 2024", "claude-instant-1.2", ["claude-haiku-4-5-20251001"]]],
];

function mainRow(row) {
  return '<tr><td class="docs-nowrap"><span role="button" tabindex="0" id="_R_gq6e6b4lubtqbsdivd5urdalb_" data-base-ui-tooltip-trigger="" aria-label="Copy model ID ' + row[0] + '" data-inherit-color="" class="cds-reset cds-text-link cds-text-link-underline inline text-inherit cursor-pointer no-underline" data-cds="TextLink"><code class="docs-model-id font-mono">' + row[0] + '</code></span></td><td class="docs-nowrap">' + row[1] + '</td><td class="docs-nowrap">N/A</td><td>Not sooner than November 9, 2027</td></tr>';
}

// The span-without-code shape the page had before.
function olderMainRow(row) {
  return '<tr><td><span class="inline-block cursor-pointer select-none px-1 py-0.5 font-mono" data-state="closed">' + row[0] + '</span></td>\n<td>' + row[1] + '</td><td>N/A</td><td>N/A</td></tr>';
}

function historyRow(row) {
  var replacements = row[2].map(function (id) { return "<code>" + id + "</code>"; }).join(" or ");
  return '<tr><td style="text-align:left" class="docs-nowrap">' + row[0] + '</td><td style="text-align:left"><code>' + row[1] + '</code></td><td style="text-align:left">' + replacements + "</td></tr>";
}

var PARAMETER_TABLE = '<table><thead><tr><th>Parameter</th><th>Status</th><th>Behavior</th><th>Recommended replacement</th></tr></thead><tbody><tr><td><code>temperature</code>, <code>top_p</code>, <code>top_k</code></td><td>Removed in <a href="/docs/en/api/migration-2026-10-21#sampling-parameters">API version <code data-link-continues="before">2026-10-21</code></a></td><td>Returns a 400 error.</td><td>Omit and use <a href="/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices">prompting</a> to guide model behavior.</td></tr></tbody></table>';

var NAVIGATION = '<a href="/docs/en/build-with-claude/claude-on-vertex-ai#api-model-ids">claude-on-vertex-ai</a><p>claude-opus-9 in prose</p>';

function page(options) {
  var o = options || {};
  var main = o.main || MAIN;
  var history = o.history || HISTORY;
  var row = o.row || mainRow;
  var html = NAVIGATION;
  if (main.length) {
    html += '<table><thead><tr><th scope="col">API model name</th><th scope="col">Current state</th><th scope="col">Deprecated</th><th scope="col">Tentative retirement date</th></tr></thead><tbody>' + main.map(row).join("") + "</tbody></table>";
  }
  history.forEach(function (rows) {
    html += "<table><thead><tr><th>Retirement date</th><th>Deprecated model</th><th>Recommended replacement</th></tr></thead><tbody>" + rows.map(historyRow).join("") + "</tbody></table>";
  });
  return html + PARAMETER_TABLE;
}

function reversedPage() {
  return page({ main: MAIN.slice().reverse(), history: HISTORY.slice().reverse() });
}

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

// The list as committed on 2026-07-31.
var JULY = {
  active: ["claude-fable-5", "claude-haiku-4-5-20251001", "claude-opus-4-5-20251101", "claude-opus-4-6",
    "claude-opus-4-7", "claude-opus-4-8", "claude-opus-5", "claude-sonnet-4-5-20250929", "claude-sonnet-4-6",
    "claude-sonnet-5"],
  deprecated: ["claude-opus-4-1-20250805"],
  retired: ["claude-1.0", "claude-1.1", "claude-1.2", "claude-1.3", "claude-2.0", "claude-2.1",
    "claude-3-5-haiku-20241022", "claude-3-5-sonnet-20240620", "claude-3-5-sonnet-20241022",
    "claude-3-7-sonnet-20250219", "claude-3-haiku-20240307", "claude-3-opus-20240229",
    "claude-3-sonnet-20240229", "claude-instant-1.0", "claude-instant-1.1", "claude-instant-1.2",
    "claude-opus-4-20250514", "claude-sonnet-4-20250514"],
};

function statuses(lists) {
  var out = {};
  Object.keys(lists).forEach(function (status) {
    lists[status].forEach(function (id) { out[id] = status; });
  });
  return out;
}

var ADDED = ["claude-fable-5-1", "claude-fable-5-2", "claude-haiku-5-5", "claude-opus-5-5", "claude-opus-5-6",
  "claude-sonnet-5-5", "claude-sonnet-5-6"];
var CHANGED = {
  "claude-opus-4-1-20250805": "retired",
  "claude-opus-4-5-20251101": "deprecated",
  "claude-sonnet-4-5-20250929": "retired",
};

var TODAY = Object.assign(statuses(JULY), CHANGED);
ADDED.forEach(function (id) { TODAY[id] = "active"; });

function catalogText(byId) {
  var models = Object.keys(byId).sort().map(function (id) {
    return { id: id, displayName: id, createdAt: null, status: byId[id] };
  });
  return JSON.stringify({ generatedAt: "2026-07-31T16:37:55.539Z", source: "deprecations-page", models: models }, null, 2) + "\n";
}

function statusesOf(models) {
  var out = {};
  models.forEach(function (m) { out[m.id] = m.status; });
  return out;
}

// ---------------------------------------------------------------------------
// Running the script
// ---------------------------------------------------------------------------

// Sends the script's one request to the local server and refuses any other;
// shortens its time limit so that an unanswered request ends quickly.
var PRELOAD = [
  "var real = global.fetch;",
  "global.fetch = function (url, init) {",
  "  if (String(url) !== " + JSON.stringify(PAGE_URL) + ") {",
  "    return Promise.reject(new Error('unexpected request: ' + url));",
  "  }",
  "  return real(process.env.TEST_PAGE_ADDRESS, init);",
  "};",
  "var timeout = AbortSignal.timeout.bind(AbortSignal);",
  "AbortSignal.timeout = function () { return timeout(2000); };",
].join("\n");

// reply: a string served with 200, a number as an error status, null for no answer.
async function runScript(reply, committed) {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-"));
  ["scripts/generate-model-catalog.js", "lib/model-families.js"].forEach(function (file) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, file), path.join(dir, file));
  });
  var catalogPath = path.join(dir, "lib", "generated", "claude-model-catalog.json");
  fs.mkdirSync(path.dirname(catalogPath), { recursive: true });
  fs.writeFileSync(catalogPath, committed);
  fs.writeFileSync(path.join(dir, "preload.js"), PRELOAD);

  var server = http.createServer(function (req, res) {
    if (reply === null) return;
    res.statusCode = typeof reply === "number" ? reply : 200;
    res.end(typeof reply === "number" ? "error" : reply);
  });
  await new Promise(function (resolve) { server.listen(0, "127.0.0.1", resolve); });
  try {
    var env = Object.assign({}, process.env, {
      TEST_PAGE_ADDRESS: "http://127.0.0.1:" + server.address().port + "/",
      // A key in the environment changes nothing: the page is the one source.
      ANTHROPIC_API_KEY: "test-key",
    });
    var result = await new Promise(function (resolve) {
      execFile(process.execPath, ["--require", path.join(dir, "preload.js"), path.join(dir, "scripts", "generate-model-catalog.js")],
        { env: env, timeout: 30000 }, function (err, stdout, stderr) {
          resolve({ code: err ? err.code : 0, stdout: stdout, output: stdout + stderr });
        });
    });
    result.after = fs.readFileSync(catalogPath, "utf8");
    return result;
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

// ---------------------------------------------------------------------------
// Reading the page
// ---------------------------------------------------------------------------

test("every model of the main table is read with its state, and one only in a deprecation table is retired", function () {
  var read = gen.readModelsFromHtml(page());
  MAIN.forEach(function (row) {
    assert.equal(read.stated[row[0]], row[1].toLowerCase(), row[0]);
  });
  var mainIds = MAIN.map(function (row) { return row[0]; });
  var onlyHistory = HISTORY.flat().map(function (row) { return row[1]; })
    .filter(function (id) { return mainIds.indexOf(id) === -1; });
  onlyHistory.forEach(function (id) { assert.equal(read.stated[id], "retired", id); });
  assert.deepEqual(Object.keys(read.stated).sort(), mainIds.concat(onlyHistory).sort(), "nothing else is read as a model");
});

test("a cell that names two models gives both, and neither overrides what the main table says", function () {
  var read = gen.readModelsFromHtml(page({
    main: [["claude-opus-5-6", "Deprecated"]],
    history: [HISTORY[0]],
  }));
  assert.deepEqual(read.suggested.sort(), ["claude-opus-5-5", "claude-opus-5-6"]);
  assert.equal(read.stated["claude-opus-5-6"], "deprecated");
  assert.equal(read.stated["claude-opus-5-5"], undefined, "a recommendation states no state");
});

// ---------------------------------------------------------------------------
// The script
// ---------------------------------------------------------------------------

var UNTOUCHED = [
  { name: "the same list in today's markup", reply: page(), committed: TODAY },
  { name: "the same list in another order", reply: reversedPage(), committed: TODAY },
  { name: "the same list in the older markup", reply: page({ row: olderMainRow }), committed: TODAY },
  { name: "a page with few models", reply: page({ main: [["claude-opus-5", "Active"]], history: [] }), committed: TODAY },
  { name: "a page with no model", reply: "<html><body>moved</body></html>", committed: TODAY, warns: true },
  { name: "a page without the main table", reply: page({ main: [] }), committed: TODAY, warns: true },
  { name: "an error", reply: 503, committed: TODAY, warns: true },
  { name: "a time-out", reply: null, committed: TODAY, warns: true },
  { name: "a page beyond the size limit", reply: page() + " ".repeat(6000000), committed: statuses(JULY), warns: true },
  { name: "many rows that never close", reply: "<tr>".repeat(250000), committed: TODAY, warns: true },
  { name: "many cells and marks that never close", reply: "<tr>" + "<td><sup>".repeat(100000) + "<".repeat(200000) + "</td></tr>", committed: TODAY, warns: true },
];

test("the committed file stays byte for byte when no model has changed or none is found", async function (t) {
  for (var row of UNTOUCHED) {
    await t.test(row.name, async function () {
      var committed = catalogText(row.committed);
      var result = await runScript(row.reply, committed);
      assert.equal(result.code, 0, result.output);
      assert.equal(result.after, committed);
      assert.equal(/^::warning /m.test(result.stdout), Boolean(row.warns), result.output);
      assert.doesNotMatch(result.output, /unexpected request/);
    });
  }
});

test("a new id or another status is written, and the picker then follows the page", async function () {
  var result = await runScript(page(), catalogText(statuses(JULY)));
  assert.equal(result.code, 0, result.output);
  var models = JSON.parse(result.after).models;
  assert.deepEqual(statusesOf(models), TODAY, "every mythos model is left out, every earlier entry stays");

  var offered = modelCatalog.applyRetiredMarking(
    modelCatalog.mergeModelCatalog([], modelCatalog.filterSelectableCatalogModels(models)));
  var byValue = {};
  offered.forEach(function (m) { byValue[m.value] = m; });
  Object.keys(TODAY).forEach(function (id) {
    assert.equal(Boolean(byValue[id]), TODAY[id] !== "retired", id);
    if (byValue[id]) assert.equal(Boolean(byValue[id].isDeprecated), TODAY[id] === "deprecated", id);
  });
});

test("only what the page states changes a committed entry", async function () {
  var committed = Object.assign({}, TODAY, { "claude-opus-5-5": "deprecated" });
  var result = await runScript(page({
    main: [
      ["claude-opus-5", "Deprecated<sup>1</sup>"],
      ["claude-opus-4-8", "Suspended"],
      ["claude-opus-9", "Suspended"],
      ["claude-mythos-5", "Retired"],
      ["claude-opus-4-7", "constructor"],
      ["claude-opus-4-6", "__proto__"],
    ],
    history: [[["January 1, 2999", "claude-opus-4-5-20251101", ["claude-opus-5-6", "claude-opus-5-5"]]],
      [["TBD", "claude-sonnet-4-6", []], ["To be announced", "claude-sonnet-5", []]]],
  }), catalogText(committed));
  assert.equal(result.code, 0, result.output);
  assert.deepEqual(statusesOf(JSON.parse(result.after).models), Object.assign({}, committed, { "claude-opus-5": "deprecated" }),
    "a recommendation, an unknown state word, a retirement still ahead and an unreadable date retire nothing");
  var warning = result.stdout.split("\n").filter(function (line) { return line.indexOf("::warning ") === 0; }).join(" ");
  ["claude-opus-4-8", "claude-opus-9", "claude-opus-4-7", "claude-opus-4-6", "claude-sonnet-4-6", "claude-sonnet-5"].forEach(function (id) {
    assert.ok(warning.split(/[\s,]+/).indexOf(id) !== -1, "the run warns about " + id);
  });
});
