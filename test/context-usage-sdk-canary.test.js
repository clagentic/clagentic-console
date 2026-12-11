// Canary for the SDK surface the context meter rests on. query.getContextUsage()
// is not documented upstream, so an SDK upgrade can drop it or one of the fields
// the console reads without any notice. This test reads the installed package's
// own declared types and fails, naming the SDK version and each missing member,
// when that happens. The field list is the one the daemon validator and the
// browser renderers use (lib/public/context-usage-shape.js).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

var require = createRequire(import.meta.url);
var shape = require('../lib/public/context-usage-shape.js');
var SDK = '@anthropic-ai/claude-agent-sdk';

// The package keeps no "./package.json" export, so its directory is found from
// the resolved entry point and its manifest names the declaration file.
function readInstalledSdk() {
  var dir = path.dirname(require.resolve(SDK));
  var manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  var typesFile = manifest.types || manifest.typings;
  assert.ok(typesFile, SDK + ' package.json names no types file');
  return { version: manifest.version, text: fs.readFileSync(path.join(dir, typesFile), 'utf8') };
}

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '');
}

// The text between the braces of `type|interface NAME ... {`, nested braces
// removed, so only the members declared at its own level remain.
function topLevelMembers(text, typeName) {
  var m = new RegExp('(?:type|interface)\\s+' + typeName + '\\b[^{]*\\{').exec(text);
  if (!m) return null;
  var depth = 1;
  var flat = '';
  for (var i = m.index + m[0].length; i < text.length && depth > 0; i++) {
    var ch = text[i];
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; continue; }
    else if (depth === 1) flat += ch;
  }
  var names = [];
  flat.split(/[;\n]/).forEach(function (stmt) {
    var f = /^\s*(\w+)\??\s*:/.exec(stmt);
    if (f) names.push(f[1]);
  });
  return names;
}

/**
 * @returns {string[]} what the declaration text no longer provides
 */
function missingFromDeclaration(rawText) {
  var text = stripComments(rawText);
  var missing = [];
  var q = /\bgetContextUsage\s*\([^)]*\)\s*:\s*Promise<\s*(\w+)\s*>/.exec(text);
  if (!q) return ['Query.getContextUsage()'];
  var members = topLevelMembers(text, q[1]);
  if (!members) return ['result type ' + q[1]];
  shape.CONTEXT_USAGE_FIELDS.forEach(function (f) {
    if (members.indexOf(f.name) === -1) missing.push(q[1] + '.' + f.name);
  });
  return missing;
}

function failureMessage(version, missing) {
  return SDK + ' ' + version + ' no longer declares: ' + missing.join(', ') +
    '. The context meter depends on these (see the Context meter section of docs/guides/architecture.md).';
}

test('the installed SDK still declares getContextUsage() and every field the console reads', function () {
  var sdk = readInstalledSdk();
  var missing = missingFromDeclaration(sdk.text);
  assert.deepEqual(missing, [], failureMessage(sdk.version, missing));
});

var NEGATIVE_ROWS = [{ name: 'getContextUsage' }]
  .concat(shape.CONTEXT_USAGE_FIELDS.map(function (f) { return { name: f.name, field: f.name }; }));

NEGATIVE_ROWS.forEach(function (row) {
  test('canary detects a declaration without ' + row.name, function () {
    var sdk = readInstalledSdk();
    var modified;
    if (row.field) {
      // Rename the field only inside the result type; other types in the file
      // declare members of the same name.
      var typeName = /\bgetContextUsage\s*\([^)]*\)\s*:\s*Promise<\s*(\w+)\s*>/.exec(sdk.text)[1];
      var start = new RegExp('(?:type|interface)\\s+' + typeName + '\\b[^{]*\\{').exec(sdk.text).index;
      modified = sdk.text.slice(0, start) +
        sdk.text.slice(start).replace(new RegExp('\\n    ' + row.field + '\\??:'), '\n    renamed_' + row.field + ':');
    } else {
      modified = sdk.text.replace(/\bgetContextUsage\b/g, 'renamedGetContextUsage');
    }
    assert.notEqual(modified, sdk.text, 'the modification changed the declaration text');
    var missing = missingFromDeclaration(modified);
    assert.equal(missing.length, 1, 'exactly the removed member is reported: ' + missing.join(', '));
    assert.ok(missing[0].indexOf(row.field || 'getContextUsage') !== -1);
    assert.ok(failureMessage(sdk.version, missing).indexOf(sdk.version) !== -1, 'the message names the SDK version');
  });
});
