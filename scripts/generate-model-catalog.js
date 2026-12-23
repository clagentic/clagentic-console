#!/usr/bin/env node
'use strict';

// generate-model-catalog.js — release-time generator for
// lib/generated/claude-model-catalog.json.
//
// Runs in CI (.github/workflows/release.yml, `stable` job), never at install
// time or runtime. Its one source is the vendor's public model-deprecations
// page, which needs no key.
//
// What a release may change in the committed list:
//   - an id is added when it is new and of a family the console knows
//     (lib/model-families.js);
//   - a status changes when the page states another one: a model's row in the
//     main table, or, for a model without such a row, its place in the
//     "Deprecated model" column of a deprecation table (retired, or deprecated
//     while the retirement date of that row is still ahead);
//   - nothing is removed, and nothing changes because the page did not name it.
// The file is written only when one of the first two happens. A page that
// cannot be fetched, or has no model in a main table, leaves the file alone and
// marks the run with a warning.
//
// Rows are read by position (main table: id, state; deprecation table: date,
// deprecated, replacements) and ids by their form, not by class names or the
// elements around them, which the docs site restyles.

const fs = require('fs');
const path = require('path');
const families = require('../lib/model-families');

const CATALOG_PATH = path.join(__dirname, '..', 'lib', 'generated', 'claude-model-catalog.json');
const DEPRECATIONS_PAGE_URL = 'https://platform.claude.com/docs/en/about-claude/model-deprecations';
const FETCH_TIMEOUT_MS = 30000;
const MODEL_ID_RE = /claude-[a-z0-9]+(?:[.-][a-z0-9]+)*/g;
const STATES = { active: 'active', deprecated: 'deprecated', retired: 'retired' };

// The text of each cell of each table row. Footnote marks are dropped so that
// they do not become part of an id or a state.
function tableRows(html) {
  const rows = html.match(/<tr\b[\s\S]*?<\/tr>/g) || [];
  return rows.map(function (row) {
    return (row.match(/<td\b[\s\S]*?<\/td>/g) || []).map(function (cell) {
      return cell.replace(/<sup\b[\s\S]*?<\/sup>/g, '').replace(/<[^>]*>/g, ' ').trim();
    });
  });
}

function idsIn(cell) {
  return (cell || '').match(MODEL_ID_RE) || [];
}

// Returns { stated, suggested }.
//   stated    — id to 'active' | 'deprecated' | 'retired' | 'unknown' (a state
//               word this script does not know). Empty when the page has no
//               main table: without it "only in a deprecation table" cannot be
//               told from "not read".
//   suggested — ids the page recommends as a replacement. That says the model
//               exists, not what state it is in.
function readModelsFromHtml(html) {
  const main = {};
  const history = {};
  const suggested = new Set();

  tableRows(html).forEach(function (cells) {
    const first = idsIn(cells[0]);
    if (first.length === 1 && first[0] === cells[0]) {
      const state = STATES[(cells[1] || '').toLowerCase()] || 'unknown';
      if (!main[cells[0]] || main[cells[0]] === 'unknown') main[cells[0]] = state;
      return;
    }
    const old = idsIn(cells[1]);
    if (!old.length) return;
    const state = Date.parse(cells[0]) > Date.now() ? 'deprecated' : 'retired';
    old.forEach(function (id) { history[id] = state; });
    idsIn(cells[2]).forEach(function (id) { suggested.add(id); });
  });

  if (!Object.keys(main).length) return { stated: {}, suggested: [] };

  const stated = Object.assign(history, main);
  return { stated: stated, suggested: Array.from(suggested) };
}

// Applies a reading to the committed entries. Returns the new list, sorted by
// id, or null when no id is new and no status differs.
function updateModels(existing, read) {
  const byId = {};
  existing.forEach(function (m) { if (m && m.id) byId[m.id] = m; });
  let changed = false;

  function add(id, status) {
    if (byId[id] || !families.parseClaudeModelVersion(id)) return;
    byId[id] = { id: id, displayName: id, createdAt: null, status: status };
    changed = true;
  }

  Object.keys(read.stated).forEach(function (id) {
    const status = read.stated[id];
    if (status === 'unknown') return;
    if (!byId[id]) return add(id, status);
    if (byId[id].status !== status) {
      byId[id] = Object.assign({}, byId[id], { status: status });
      changed = true;
    }
  });
  read.suggested.forEach(function (id) {
    if (!read.stated[id]) add(id, 'active');
  });

  if (!changed) return null;
  return Object.keys(byId).sort().map(function (id) { return byId[id]; });
}

function readExistingModels() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
    if (parsed && Array.isArray(parsed.models)) return parsed.models;
  } catch (e) {
    // Missing or corrupt: there is nothing to keep, so the page fills it.
  }
  return [];
}

// A GitHub Actions annotation: the step stays green, so a plain log line would
// go unseen.
function warn(message) {
  console.log('::warning title=Claude model catalog::' + message);
}

async function fetchPage() {
  const res = await fetch(DEPRECATIONS_PAGE_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.text();
}

async function main() {
  let html;
  try {
    html = await fetchPage();
  } catch (err) {
    warn('the model page could not be fetched (' + (err.message || err) + '); the list is unchanged.');
    return;
  }

  const read = readModelsFromHtml(html);
  const ids = Object.keys(read.stated);
  if (!ids.length) {
    warn('no model was found in a main table on ' + DEPRECATIONS_PAGE_URL + '; the list is unchanged.');
    return;
  }
  const unknown = ids.filter(function (id) { return read.stated[id] === 'unknown'; });
  if (unknown.length) {
    warn('unknown state on the model page, nothing taken over for: ' + unknown.join(', '));
  }

  const models = updateModels(readExistingModels(), read);
  if (!models) {
    console.log('[generate-model-catalog] no model has changed.');
    return;
  }
  const payload = { generatedAt: new Date().toISOString(), source: 'deprecations-page', models: models };
  fs.mkdirSync(path.dirname(CATALOG_PATH), { recursive: true });
  fs.writeFileSync(CATALOG_PATH, JSON.stringify(payload, null, 2) + '\n');
  console.log(`[generate-model-catalog] wrote ${CATALOG_PATH} (${models.length} models)`);
}

// Requiring this file must not fetch anything.
if (require.main === module) {
  main().catch(function (err) {
    // A source that fails is handled in main(); this is a fault in the script or
    // the checkout, and it fails the step.
    console.error('[generate-model-catalog] unexpected error: ' + (err && err.stack || err));
    process.exit(1);
  });
}

module.exports = {
  readModelsFromHtml: readModelsFromHtml,
};
