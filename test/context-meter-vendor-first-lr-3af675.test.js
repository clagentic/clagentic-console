// Regression / coverage tests for lr-3af675: the context meter reported
// wrong numbers because a hardcoded model-name -> context-window table was
// consulted BEFORE the vendor's own reported window, contradicting its own
// documented fallback-only contract. Operator direction: delete the table
// entirely, invert resolution to vendor-first, and render the meter as
// unknown/indeterminate (never a guessed number) when no vendor value is
// available.
//
// Before this task there was ZERO coverage for accumulateUsage,
// accumulateContext, updateContextPanel, renderCtxPopover,
// resolveContextWindow, the Claude message_start usage extraction, or the
// post-compaction re-read. This file covers:
//   (A) resolveContextWindow / getEffectiveContextFill — vendor-first,
//       unknown/indeterminate state (lib/public/modules/app-panels.js)
//   (B) accumulateContext / accumulateUsage — cache_creation_input_tokens
//       now counted toward context fill (lib/public/modules/app-panels.js)
//   (C) claude.js's message_start usage extraction — cache_creation
//       inclusion at the source (lib/yoke/adapters/claude.js)
//   (D) codex.js's getContextUsage — no longer returns a fabricated rich-
//       usage-shaped object (lib/yoke/adapters/codex.js)
//   (E) post-compaction re-read (lib/sdk-message-processor.js)
//
// (A)/(B) reuse the same minimal-DOM-stub + dynamic-import pattern as
// test/custom-model-capability-fallback-lr-f22787.test.js (app-panels.js
// has no top-level DOM access itself, but its import graph transitively
// reaches modules that do).

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

function makeFakeElement() {
  var el = {
    style: {},
    classList: { add: function () {}, remove: function () {}, toggle: function () {}, contains: function () { return false; } },
    appendChild: function (c) { return c; },
    removeChild: function () {},
    setAttribute: function () {},
    getAttribute: function () { return null; },
    addEventListener: function () {},
    removeEventListener: function () {},
    querySelector: function () { return null; },
    querySelectorAll: function () { return []; },
    getBoundingClientRect: function () { return { width: 0, height: 0, top: 0, left: 0 }; },
    textContent: "",
    innerHTML: "",
    dataset: {},
    removeAttribute: function () {},
  };
  return el;
}

global.document = {
  addEventListener: function () {},
  removeEventListener: function () {},
  createElement: function () { return makeFakeElement(); },
  getElementById: function () { return makeFakeElement(); },
  querySelector: function () { return null; },
  querySelectorAll: function () { return []; },
  body: makeFakeElement(),
};
global.window = { innerWidth: 1024, innerHeight: 768, addEventListener: function () {}, removeEventListener: function () {} };
global.lucide = { createIcons: function () {} };
global.requestAnimationFrame = function () { return 0; };
global.cancelAnimationFrame = function () {};
global.localStorage = {
  _data: {},
  getItem: function (k) { return Object.prototype.hasOwnProperty.call(this._data, k) ? this._data[k] : null; },
  setItem: function (k, v) { this._data[k] = String(v); },
  removeItem: function (k) { delete this._data[k]; },
};
global.marked = { use: function () {}, parse: function (s) { return s; }, setOptions: function () {} };
global.mermaid = { initialize: function () {}, render: function () { return Promise.resolve({ svg: '' }); } };

var appPanels = await import('../lib/public/modules/app-panels.js');
var storeMod = await import('../lib/public/modules/store.js');

var resolveContextWindow = appPanels.resolveContextWindow;
var getEffectiveContextFill = appPanels.getEffectiveContextFill;
var accumulateContext = appPanels.accumulateContext;
var accumulateUsage = appPanels.accumulateUsage;
var getContextData = appPanels.getContextData;
var getSessionUsage = appPanels.getSessionUsage;
var createStore = storeMod.createStore;

test.beforeEach(function () {
  createStore({ replayingHistory: false });
});

// ---------------------------------------------------------------------------
// (A) resolveContextWindow / getEffectiveContextFill — vendor-first,
//     unknown/indeterminate state
// ---------------------------------------------------------------------------

test('lr-3af675: resolveContextWindow returns the vendor value unchanged when positive', function () {
  assert.equal(resolveContextWindow(200000), 200000);
  assert.equal(resolveContextWindow(1000000), 1000000);
});

test('lr-3af675: resolveContextWindow returns 0 (unknown) for a missing/zero/non-numeric vendor value — never a guessed default', function () {
  assert.equal(resolveContextWindow(0), 0);
  assert.equal(resolveContextWindow(null), 0);
  assert.equal(resolveContextWindow(undefined), 0);
  assert.equal(resolveContextWindow('claude-sonnet-4'), 0, 'a model NAME must never be treated as a window size');
  assert.equal(resolveContextWindow(-1), 0);
});

test('lr-3af675: no hardcoded model-name table is consulted — a model whose name substring-matches a former table entry resolves to unknown without an explicit vendor value', function () {
  // Regression pin for FINDING 1: claude-sonnet-4-5 used to substring-match
  // the old "claude-sonnet-4" table key and silently resolve to 1,000,000
  // even though its real window is 200,000. There is no table anymore, so
  // resolution depends ONLY on the vendor value passed in.
  createStore({ currentModel: 'claude-sonnet-4-5', replayingHistory: false });
  accumulateContext(0.01, { input_tokens: 1000, output_tokens: 10 }, null, null);
  var cd = getContextData();
  assert.equal(cd.contextWindow, 0, 'with no modelUsage.contextWindow reported, the window must be unknown (0), never inferred from the model name');
});

test('lr-3af675: getEffectiveContextFill reports (0, 0) before any turn has completed — the meter must render blank, not a fabricated 0/200K/0%', function () {
  createStore({ richContextUsage: null, replayingHistory: false });
  // Fresh contextData (module state) — resetContextData() would also reach
  // this state; accumulateContext has not been called in this test.
  appPanels.resetContextData();
  var fill = getEffectiveContextFill();
  assert.equal(fill.win, 0, 'no vendor window known yet -> unknown, not a guess');
});

test('lr-3af675: getEffectiveContextFill prefers the rich context-usage breakdown when present', function () {
  createStore({
    replayingHistory: false,
    richContextUsage: { totalTokens: 55000, maxTokens: 200000, categories: [] },
  });
  appPanels.resetContextData();
  // Also populate contextData via accumulateContext with a DIFFERENT figure,
  // to prove richContextUsage wins when both are present.
  createStore({
    replayingHistory: false,
    richContextUsage: { totalTokens: 55000, maxTokens: 200000, categories: [] },
    currentModel: 'claude-sonnet-4-6',
  });
  accumulateContext(0.02, { input_tokens: 40000 }, { 'claude-sonnet-4-6': { contextWindow: 200000 } }, null);

  var fill = getEffectiveContextFill();
  assert.equal(fill.used, 55000, 'the rich breakdown\'s totalTokens must win over contextData.input when both are available');
  assert.equal(fill.win, 200000);
});

test('lr-3af675: getEffectiveContextFill falls back to contextData when richContextUsage has no usable maxTokens', function () {
  createStore({
    replayingHistory: false,
    richContextUsage: { totalTokens: 999, maxTokens: 0, categories: [] }, // vendor reported no window here
    currentModel: 'claude-sonnet-4-6',
  });
  appPanels.resetContextData();
  accumulateContext(0.02, { input_tokens: 12345 }, { 'claude-sonnet-4-6': { contextWindow: 200000 } }, null);

  var fill = getEffectiveContextFill();
  assert.equal(fill.used, 12345, 'must fall back to contextData.input when the rich breakdown has no positive maxTokens');
  assert.equal(fill.win, 200000);
});

// ---------------------------------------------------------------------------
// (B) accumulateContext / accumulateUsage — vendor-first window + cache_creation
// ---------------------------------------------------------------------------

test('lr-3af675: accumulateContext takes the window straight from vendor-reported modelUsage.contextWindow', function () {
  createStore({ currentModel: 'gpt-5.5', replayingHistory: false });
  appPanels.resetContextData();
  accumulateContext(0.03, { input_tokens: 500 }, { 'gpt-5.5': { contextWindow: 1048576 } }, null);
  var cd = getContextData();
  assert.equal(cd.contextWindow, 1048576, 'the vendor-reported window must be used verbatim, no table lookup involved');
});

test('lr-3af675: accumulateContext falls back input to input_tokens + cache_read_input_tokens + cache_creation_input_tokens when no lastStreamInputTokens is given (all three usage fields are disjoint and occupy the window)', function () {
  createStore({ currentModel: 'claude-sonnet-4-6', replayingHistory: false });
  appPanels.resetContextData();
  accumulateContext(0.05, {
    input_tokens: 1000,
    cache_read_input_tokens: 2000,
    cache_creation_input_tokens: 3000,
    output_tokens: 50,
  }, null, null);
  var cd = getContextData();
  assert.equal(cd.input, 6000, 'FINDING 3: cache_creation_input_tokens was previously omitted from the context-fill sum');
});

test('lr-3af675: accumulateUsage sessionUsage.context also includes cache_creation_input_tokens in its fallback sum', function () {
  createStore({ replayingHistory: false });
  appPanels.resetUsage();
  accumulateUsage(0.05, {
    input_tokens: 100,
    cache_read_input_tokens: 200,
    cache_creation_input_tokens: 300,
    output_tokens: 10,
  }, null);
  var su = getSessionUsage();
  assert.equal(su.context, 600, 'the usage-panel context figure must also count cache_creation_input_tokens');
});

test('lr-3af675: accumulateContext prefers lastStreamInputTokens over the summed fallback when both are available', function () {
  createStore({ currentModel: 'claude-sonnet-4-6', replayingHistory: false });
  appPanels.resetContextData();
  accumulateContext(0.05, {
    input_tokens: 1000,
    cache_read_input_tokens: 2000,
    cache_creation_input_tokens: 3000,
  }, null, 9999);
  var cd = getContextData();
  assert.equal(cd.input, 9999, 'lastStreamInputTokens (the accurate per-call figure) must still win when present');
});

// ---------------------------------------------------------------------------
// (C) claude.js's message_start usage extraction — cache_creation inclusion
//     at the source (this is the field that becomes lastStreamInputTokens)
// ---------------------------------------------------------------------------

test('lr-3af675: claude.js flattenEvent message_start includes cache_creation_input_tokens in inputTokens', async function () {
  var claudeAdapter = await import('../lib/yoke/adapters/claude.js');
  var flattenEvent = claudeAdapter._test_flattenEvent;
  assert.equal(typeof flattenEvent, 'function', '_test_flattenEvent must be exported from lib/yoke/adapters/claude.js');

  var raw = {
    type: 'stream_event',
    event: {
      type: 'message_start',
      message: {
        usage: {
          input_tokens: 1000,
          cache_read_input_tokens: 2000,
          cache_creation_input_tokens: 3000,
        },
      },
    },
  };
  var result = flattenEvent(raw);
  assert.equal(result.yokeType, 'turn_start');
  assert.equal(result.inputTokens, 6000,
    'input_tokens + cache_read_input_tokens + cache_creation_input_tokens -- all three are disjoint and occupy the window (the input_tokens + cache_read_input_tokens sum was already correct; cache_creation_input_tokens was the omission)');
});

test('lr-3af675: claude.js flattenEvent message_start with no cache_creation_input_tokens still sums correctly (field absent, not present-as-zero-in-a-different-shape)', async function () {
  var claudeAdapter = await import('../lib/yoke/adapters/claude.js');
  var flattenEvent = claudeAdapter._test_flattenEvent;

  var raw = {
    type: 'stream_event',
    event: {
      type: 'message_start',
      message: { usage: { input_tokens: 500, cache_read_input_tokens: 100 } },
    },
  };
  var result = flattenEvent(raw);
  assert.equal(result.inputTokens, 600);
});

// ---------------------------------------------------------------------------
// (D) codex.js's getContextUsage — no fabricated rich-usage shape
// ---------------------------------------------------------------------------

test('lr-3af675: codex.js QueryHandle.getContextUsage() resolves null instead of a flat usage object masquerading as rich context data', async function () {
  var codexAdapter = await import('../lib/yoke/adapters/codex.js');
  var createHandle = codexAdapter._test_createCodexQueryHandle;
  assert.equal(typeof createHandle, 'function', '_test_createCodexQueryHandle must be exported from lib/yoke/adapters/codex.js');

  var handle = createHandle(
    { started: false, send: function () { return Promise.resolve({}); } },
    { model: 'gpt-5.5' }
  );

  var usage = await handle.getContextUsage();
  assert.equal(usage, null,
    'FINDING 5: returning state.lastUsage here made the frontend richContextUsage truthiness check pass ' +
    'and render a confident but fabricated "0 / 200K - 0%" popover for Codex sessions. Must resolve null so ' +
    'the frontend falls through to its unknown/unsupported state instead.');
});

// ---------------------------------------------------------------------------
// (E) post-compaction re-read (lib/sdk-message-processor.js)
// ---------------------------------------------------------------------------

test('lr-3af675: the compacting -> not-compacting transition re-reads vendor context usage and pushes a fresh context_usage message', async function () {
  var { attachMessageProcessor } = await import('../lib/sdk-message-processor.js');

  var sent = [];
  var sm = {
    skillMeta: [], workflowMeta: [], skillNames: [], slashCommands: null,
    currentModel: null, _savedDefaultModel: null,
    sendAndRecord: function (session, obj) { sent.push(obj); },
    sendToSession: function (session, obj) { sent.push(obj); },
    saveSessionFile: function () {}, broadcastSessionList: function () {},
    modelsByVendor: {}, availableModels: [], availableVendors: [], installedVendors: [],
  };

  var processor = attachMessageProcessor({
    sm: sm,
    send: function (obj) { sent.push(obj); },
    slug: 'test-slug', cwd: '/tmp', pushModule: null,
    getNotificationsModule: function () { return null; },
    adapter: { vendor: 'claude' },
    onProcessingChanged: function () {}, onTurnDone: null, onAutoTitle: null,
    opts: {},
    discoverSkillDirs: function () { return []; },
    mergeSkills: function () { return []; },
    discoverWorkflows: function () { return []; },
    discoverSkillsWithMeta: function () { return []; },
    mergeSkillsWithMeta: function () { return []; },
    getSDK: null,
  });

  var postCompactUsage = { totalTokens: 12000, maxTokens: 200000, categories: [] };
  var session = {
    localId: 's1', cliSessionId: null, vendor: 'claude', history: [],
    messageUUIDs: [], blocks: {}, sentToolResults: {}, pendingPermissions: {},
    pendingElicitations: {}, pendingAskUser: {}, activeTaskToolIds: {},
    taskIdMap: {}, streamedText: false, responsePreview: '', isProcessing: false,
    loop: null,
    // A compaction is already in progress when the "no longer compacting"
    // status event arrives -- this is the transition the fix targets.
    compacting: true,
    queryInstance: {
      getContextUsage: function () { return Promise.resolve(postCompactUsage); },
    },
  };

  processor.processSDKMessage(session, { yokeType: 'status', status: 'idle' });
  // getContextUsage() is fire-and-forget (a .then chain); flush microtasks.
  await new Promise(function (r) { setImmediate(r); });

  var compactingOff = sent.filter(function (m) { return m.type === 'compacting' && m.active === false; });
  assert.equal(compactingOff.length, 1, 'the compacting:false transition message must still be sent');

  var ctxMsgs = sent.filter(function (m) { return m.type === 'context_usage'; });
  assert.equal(ctxMsgs.length, 1, 'exactly one context_usage re-read must be pushed on the compacting -> not-compacting transition');
  assert.deepEqual(ctxMsgs[0].data, postCompactUsage, 'the pushed data must be the freshly re-read vendor usage, not the stale pre-compaction figure');
  assert.deepEqual(session.lastContextUsage, postCompactUsage, 'session.lastContextUsage must be updated so a later synchronous read (e.g. the next turn\'s soft context-window warn) sees the fresh value');
});

test('lr-3af675: no compaction was in progress -> no extra context_usage re-read fires on an ordinary status event', async function () {
  var { attachMessageProcessor } = await import('../lib/sdk-message-processor.js');

  var sent = [];
  var sm = {
    skillMeta: [], workflowMeta: [], skillNames: [], slashCommands: null,
    currentModel: null, _savedDefaultModel: null,
    sendAndRecord: function (session, obj) { sent.push(obj); },
    sendToSession: function (session, obj) { sent.push(obj); },
    saveSessionFile: function () {}, broadcastSessionList: function () {},
    modelsByVendor: {}, availableModels: [], availableVendors: [], installedVendors: [],
  };

  var processor = attachMessageProcessor({
    sm: sm,
    send: function (obj) { sent.push(obj); },
    slug: 'test-slug', cwd: '/tmp', pushModule: null,
    getNotificationsModule: function () { return null; },
    adapter: { vendor: 'claude' },
    onProcessingChanged: function () {}, onTurnDone: null, onAutoTitle: null,
    opts: {},
    discoverSkillDirs: function () { return []; },
    mergeSkills: function () { return []; },
    discoverWorkflows: function () { return []; },
    discoverSkillsWithMeta: function () { return []; },
    mergeSkillsWithMeta: function () { return []; },
    getSDK: null,
  });

  var getContextUsageCalls = 0;
  var session = {
    localId: 's1', cliSessionId: null, vendor: 'claude', history: [],
    messageUUIDs: [], blocks: {}, sentToolResults: {}, pendingPermissions: {},
    pendingElicitations: {}, pendingAskUser: {}, activeTaskToolIds: {},
    taskIdMap: {}, streamedText: false, responsePreview: '', isProcessing: false,
    loop: null,
    compacting: false, // never compacting
    queryInstance: {
      getContextUsage: function () { getContextUsageCalls++; return Promise.resolve({}); },
    },
  };

  processor.processSDKMessage(session, { yokeType: 'status', status: 'idle' });
  await new Promise(function (r) { setImmediate(r); });

  assert.equal(getContextUsageCalls, 0, 'getContextUsage must only be re-read on a genuine compacting -> not-compacting transition');
});

// ---------------------------------------------------------------------------
// (E2) degradation: getContextUsage() is undocumented upstream, so an unusable
//      result must leave the meter in its unknown state (lr-be51e4). One table
//      drives the real processSDKMessage entry point for the turn result and
//      the post-compaction read alike.
// ---------------------------------------------------------------------------

var GOOD_USAGE = { totalTokens: 1000, maxTokens: 200000, percentage: 0.5, model: 'm', categories: [], memoryFiles: [], isAutoCompactEnabled: true };
var PRIOR_USAGE = { totalTokens: 5, maxTokens: 100000 };

var USAGE_CASES = [
  { name: 'usable result', handle: function () { return { getContextUsage: function () { return Promise.resolve(GOOD_USAGE); } }; }, stored: true },
  { name: 'rejects', handle: function () { return { getContextUsage: function () { return Promise.reject(new Error('boom')); } }; } },
  { name: 'throws synchronously', handle: function () { return { getContextUsage: function () { throw new Error('boom'); } }; } },
  { name: 'method absent', handle: function () { return {}; } },
  { name: 'no query handle', handle: function () { return null; } },
  { name: 'resolves null', handle: function () { return { getContextUsage: function () { return Promise.resolve(null); } }; } },
  { name: 'resolves a non-object', handle: function () { return { getContextUsage: function () { return Promise.resolve('x'); } }; } },
  { name: 'maxTokens missing', handle: function () { return { getContextUsage: function () { return Promise.resolve({ totalTokens: 9 }); } }; } },
  { name: 'maxTokens zero', handle: function () { return { getContextUsage: function () { return Promise.resolve({ totalTokens: 9, maxTokens: 0 }); } }; } },
  { name: 'maxTokens negative', handle: function () { return { getContextUsage: function () { return Promise.resolve({ totalTokens: 9, maxTokens: -5 }); } }; } },
  { name: 'maxTokens NaN', handle: function () { return { getContextUsage: function () { return Promise.resolve({ totalTokens: 9, maxTokens: NaN }); } }; } },
  { name: 'maxTokens a string', handle: function () { return { getContextUsage: function () { return Promise.resolve({ totalTokens: 9, maxTokens: '200000' }); } }; } },
  { name: 'usable window, optional sections wrong-typed', handle: function () { return { getContextUsage: function () { return Promise.resolve({ maxTokens: 200000, categories: 'x', memoryFiles: 7, messageBreakdown: 'y' }); } }; }, stored: true },
];

async function drive(handleFactory, event) {
  var { attachMessageProcessor } = await import('../lib/sdk-message-processor.js');
  var sent = [];
  var sm = {
    skillMeta: [], workflowMeta: [], skillNames: [], slashCommands: null,
    currentModel: null, _savedDefaultModel: null,
    sendAndRecord: function (session, obj) { sent.push(obj); },
    sendToSession: function (session, obj) { sent.push(obj); },
    saveSessionFile: function () {}, broadcastSessionList: function () {},
    modelsByVendor: {}, availableModels: [], availableVendors: [], installedVendors: [],
  };
  var processor = attachMessageProcessor({
    sm: sm, send: function (obj) { sent.push(obj); },
    slug: 'test-slug', cwd: '/tmp', pushModule: null,
    getNotificationsModule: function () { return null; },
    adapter: { vendor: 'claude' },
    onProcessingChanged: function () {}, onTurnDone: null, onAutoTitle: null, opts: {},
    discoverSkillDirs: function () { return []; }, mergeSkills: function () { return []; },
    discoverWorkflows: function () { return []; }, discoverSkillsWithMeta: function () { return []; },
    mergeSkillsWithMeta: function () { return []; }, getSDK: null,
  });
  var session = {
    localId: 's-' + Math.random(), cliSessionId: null, vendor: 'claude', history: [],
    messageUUIDs: [], blocks: {}, sentToolResults: {}, pendingPermissions: {},
    pendingElicitations: {}, pendingAskUser: {}, activeTaskToolIds: {},
    taskIdMap: {}, streamedText: false, responsePreview: '', isProcessing: false,
    loop: null, compacting: event.yokeType === 'status', lastContextUsage: PRIOR_USAGE,
    queryInstance: handleFactory(),
  };
  var errors = [];
  var origError = console.error;
  console.error = function () { errors.push(Array.prototype.join.call(arguments, ' ')); };
  try {
    processor.processSDKMessage(session, event);
    await new Promise(function (r) { setImmediate(r); });
  } finally {
    console.error = origError;
  }
  return { sent: sent, session: session, errors: errors, processor: processor };
}

var USAGE_EVENTS = [
  { label: 'turn result', event: function () { return { yokeType: 'result', cost: 0.01, duration: 1, usage: null, modelUsage: null }; }, ack: 'done' },
  { label: 'post-compaction', event: function () { return { yokeType: 'status', status: 'idle' }; }, ack: 'compacting' },
];

for (var ue = 0; ue < USAGE_EVENTS.length; ue++) {
  for (var uc = 0; uc < USAGE_CASES.length; uc++) {
    (function (evt, c) {
      test('lr-be51e4: ' + evt.label + ' with getContextUsage ' + c.name + ' ' + (c.stored ? 'stores and sends it once' : 'keeps the meter unknown without throwing'), async function () {
        var r = await drive(c.handle, evt.event());
        var ctxMsgs = r.sent.filter(function (m) { return m.type === 'context_usage'; });
        assert.ok(r.sent.some(function (m) { return m.type === evt.ack; }), 'the ' + evt.ack + ' message is still sent');
        assert.equal(r.sent.filter(function (m) { return m.type === 'toast' || (m.type === 'error' && /context/i.test(m.text || '')); }).length, 0, 'no user-facing error');
        if (c.stored) {
          assert.equal(ctxMsgs.length, 1);
          assert.notEqual(r.session.lastContextUsage, PRIOR_USAGE);
          assert.equal(r.session.lastContextUsage, ctxMsgs[0].data);
        } else {
          assert.equal(ctxMsgs.length, 0, 'no context_usage message carries an unusable result');
          assert.equal(r.session.lastContextUsage, PRIOR_USAGE, 'the unusable result does not replace the last good one');
        }
      });
    })(USAGE_EVENTS[ue], USAGE_CASES[uc]);
  }
}

test('lr-be51e4: a drifted shape logs one line per session naming the fields, however many results arrive', async function () {
  var drifted = { maxTokens: 200000, totalTokens: 'lots', categories: 'x' };
  var r = await drive(function () { return { getContextUsage: function () { return Promise.resolve(drifted); } }; },
    { yokeType: 'result', cost: 0.01, duration: 1, usage: null, modelUsage: null });
  var origError = console.error;
  var lines = [];
  console.error = function () { lines.push(Array.prototype.join.call(arguments, ' ')); };
  try {
    r.processor.processSDKMessage(r.session, { yokeType: 'result', cost: 0.01, duration: 1, usage: null, modelUsage: null });
    r.processor.processSDKMessage(r.session, { yokeType: 'result', cost: 0.01, duration: 1, usage: null, modelUsage: null });
    await new Promise(function (res) { setImmediate(res); });
  } finally {
    console.error = origError;
  }
  var drift = r.errors.concat(lines).filter(function (l) { return l.indexOf('[clagentic-console]') !== -1 && l.indexOf('shape') !== -1; });
  assert.equal(drift.length, 1, 'exactly one drift line for the session: ' + JSON.stringify(drift));
  assert.match(drift[0], /totalTokens \(expected number, got string\)/);
  assert.match(drift[0], /categories \(expected array, got string\)/);
  assert.match(drift[0], /percentage \(missing\)/);
  assert.doesNotMatch(drift[0], /autoCompactThreshold|messageBreakdown/, 'fields the SDK declares optional are not reported when absent');
});

test('lr-be51e4: a sender-side-unusable worker context_usage meta event is dropped by the bridge, a usable one stored', async function () {
  var { createSDKBridge } = await import('../lib/sdk-bridge.js');
  var cases = [
    { data: { maxTokens: 0 }, stored: false },
    { data: { maxTokens: 'x' }, stored: false },
    { data: null, stored: false },
    { data: GOOD_USAGE, stored: true },
  ];
  for (var i = 0; i < cases.length; i++) {
    var messages = [];
    var sm = {
      sessions: new Map(), currentModel: null, currentPermissionMode: null, currentEffort: null,
      currentBetas: [], modelsByVendor: {}, availableVendors: [], installedVendors: [], defaultVendor: 'claude',
      saveSessionFile: function () {}, broadcastSessionList: function () {},
      getActiveSession: function () { return null; }, setSlashCommandsForVendor: function () {},
      sendAndRecord: function (s, o) { messages.push(o); },
      sendToSession: function (s, o) { messages.push(o); },
    };
    var events = [{ type: '_worker_meta', subtype: 'context_usage', data: { type: 'context_usage', data: cases[i].data } }];
    var handle = {
      _adapterState: null,
      [Symbol.asyncIterator]: function () {
        var idx = 0;
        return { next: function () { return Promise.resolve(idx < events.length ? { value: events[idx++], done: false } : { value: undefined, done: true }); } };
      },
      pushMessage: function () {}, close: function () {}, endInput: function () {}, abort: function () {},
    };
    var adapter = {
      vendor: 'claude', createQuery: async function () { return handle; },
      init: function () { return Promise.resolve({ models: [], skills: [] }); },
      supportedModels: function () { return Promise.resolve([]); },
      generateTitle: null, renameSession: null, forkSession: null,
    };
    var bridge = createSDKBridge({
      cwd: '/tmp/test-project', slug: 'test-project', sessionManager: sm,
      send: function (m) { messages.push(m); }, adapter: adapter, adapters: { claude: adapter },
      onProcessingChanged: function () {}, getConfig: null,
    });
    var session = {
      localId: 9000 + i, queryInstance: null, messageQueue: null, abortController: null, isProcessing: true,
      cliSessionId: null, history: [], blocks: {}, sentToolResults: {}, pendingPermissions: {},
      pendingAskUser: {}, pendingElicitations: {}, activeTaskToolIds: {}, singleTurn: false,
      lastActivityAt: Date.now(), _isCountedLive: false, _adapterWorkerState: null, _workerExitPromise: null,
      lastStreamInputTokens: 0, model: null, lastContextUsage: PRIOR_USAGE,
    };
    sm.sessions.set(session.localId, session);
    await bridge.startQuery(session, 'hello', null, null);
    await new Promise(function (r) { setImmediate(r); });
    var ctxMsgs = messages.filter(function (m) { return m.type === 'context_usage'; });
    if (cases[i].stored) {
      assert.equal(ctxMsgs.length, 1);
      assert.equal(session.lastContextUsage, cases[i].data);
    } else {
      assert.equal(ctxMsgs.length, 0, 'case ' + i + ': no context_usage for an unusable payload');
      assert.equal(session.lastContextUsage, PRIOR_USAGE);
    }
  }
});

// ---------------------------------------------------------------------------
// (F) client renderers tolerate a drifted rich object (lr-be51e4)
// ---------------------------------------------------------------------------

var popoverEl = null;
function renderPopover(rich) {
  createStore({ replayingHistory: false, richContextUsage: rich });
  if (!popoverEl) {
    var orig = global.document.createElement;
    global.document.createElement = function (tag) { var e = orig(tag); if (!popoverEl) popoverEl = e; return e; };
    try { appPanels.ensureCtxPopover(); } finally { global.document.createElement = orig; }
  }
  popoverEl.innerHTML = 'untouched';
  appPanels.renderCtxPopover();
  return popoverEl.innerHTML;
}

var DRIFTED_RICH = [
  { name: 'only the window', rich: { maxTokens: 200000 }, absent: ['Messages', 'Memory Files', 'Auto-compact'] },
  { name: 'categories not an array', rich: { maxTokens: 200000, totalTokens: 10, categories: 'x' }, absent: ['ctx-cat-bar'] },
  { name: 'category entries mistyped', rich: { maxTokens: 200000, totalTokens: 10, categories: [null, 3, { name: 'A', tokens: 'many' }] }, absent: ['ctx-cat-bar'] },
  { name: 'messageBreakdown a string', rich: { maxTokens: 200000, totalTokens: 10, messageBreakdown: 'x' }, absent: ['Messages'] },
  { name: 'messageBreakdown fields mistyped', rich: { maxTokens: 200000, totalTokens: 10, messageBreakdown: { userMessageTokens: 'a', toolCallTokens: null } }, absent: ['User', 'Tool calls'] },
  { name: 'memoryFiles entries mistyped', rich: { maxTokens: 200000, totalTokens: 10, memoryFiles: [{ path: 5, tokens: 1 }, null, { path: 'a/b' }] }, absent: ['Memory Files'] },
  { name: 'auto-compact fields mistyped', rich: { maxTokens: 200000, totalTokens: 10, isAutoCompactEnabled: 'yes', autoCompactThreshold: 'x' }, absent: ['Auto-compact'] },
  { name: 'totalTokens absent', rich: { maxTokens: 200000 }, absent: ['0%', '0 / '] },
  { name: 'a category color holding a double quote', rich: { maxTokens: 200000, totalTokens: 10, categories: [{ name: 'A', tokens: 10, color: 'red" onmouseover="x' }] }, absent: ['red" onmouseover'], present: ['background:red&quot; onmouseover=&quot;x"'] },
];

for (var dr = 0; dr < DRIFTED_RICH.length; dr++) {
  (function (c) {
    test('lr-be51e4: popover renders a rich usage with ' + c.name + ' without throwing or fabricating zeros', function () {
      var html = renderPopover(c.rich);
      assert.notEqual(html, 'untouched', 'the popover was rendered');
      c.absent.forEach(function (s) { assert.ok(html.indexOf(s) === -1, 'omitted: ' + s); });
      (c.present || []).forEach(function (s) { assert.ok(html.indexOf(s) !== -1, 'kept: ' + s); });
    });
  })(DRIFTED_RICH[dr]);
}

test('lr-be51e4: the meter fill comes from totalTokens/maxTokens when every optional section is absent', function () {
  createStore({ replayingHistory: false, richContextUsage: { totalTokens: 400, maxTokens: 1000 } });
  var fill = getEffectiveContextFill();
  assert.equal(fill.used, 400);
  assert.equal(fill.win, 1000);
});

// ---------------------------------------------------------------------------
// (F) lr-0087f7: live (intra-turn) Codex context figure. The throttle runs in
//     the real processSDKMessage under fake timers; the client rows drive the
//     real registered handler and the same fill every meter surface reads.
// ---------------------------------------------------------------------------

async function makeLiveProcessor() {
  var { attachMessageProcessor } = await import('../lib/sdk-message-processor.js');
  var sent = [];
  var recorded = [];
  var sm = {
    skillMeta: [], workflowMeta: [], skillNames: [], slashCommands: null,
    currentModel: null, _savedDefaultModel: null,
    sendAndRecord: function (session, obj) { recorded.push(obj); },
    sendToSession: function (session, obj) { sent.push(obj); },
    saveSessionFile: function () {}, broadcastSessionList: function () {},
    modelsByVendor: {}, availableModels: [], availableVendors: [], installedVendors: [],
  };
  var processor = attachMessageProcessor({
    sm: sm,
    send: function (obj) { sent.push(obj); },
    slug: 'test-slug', cwd: '/tmp', pushModule: null,
    getNotificationsModule: function () { return null; },
    adapter: { vendor: 'codex' },
    onProcessingChanged: function () {}, onTurnDone: null, onAutoTitle: null,
    opts: {},
    discoverSkillDirs: function () { return []; },
    mergeSkills: function () { return []; },
    discoverWorkflows: function () { return []; },
    discoverSkillsWithMeta: function () { return []; },
    mergeSkillsWithMeta: function () { return []; },
    getSDK: null,
  });
  var session = {
    localId: 's1', cliSessionId: null, vendor: 'codex', history: [],
    messageUUIDs: [], blocks: {}, sentToolResults: {}, pendingPermissions: {},
    pendingElicitations: {}, pendingAskUser: {}, activeTaskToolIds: {},
    taskIdMap: {}, streamedText: false, responsePreview: '', isProcessing: true,
    loop: null,
  };
  function liveSent() { return sent.filter(function (m) { return m.type === 'context_live'; }); }
  return { processor: processor, session: session, liveSent: liveSent, recorded: recorded };
}

var LIVE_INTERVAL_MS = (await import('../lib/live-context.js')).LIVE_CONTEXT_INTERVAL_MS;

var THROTTLE_ROWS = [
  {
    name: 'many figures within one interval send once, with the newest',
    steps: [['live', 100], ['live', 200], ['live', 300], ['tick', LIVE_INTERVAL_MS]],
    expect: [{ used: 300, window: 272000 }],
  },
  {
    name: 'figures in two intervals send one per interval',
    steps: [['live', 100], ['tick', LIVE_INTERVAL_MS], ['live', 200], ['live', 250], ['tick', LIVE_INTERVAL_MS]],
    expect: [{ used: 100, window: 272000 }, { used: 250, window: 272000 }],
  },
  {
    name: 'nothing is sent before the interval ends',
    steps: [['live', 100], ['tick', LIVE_INTERVAL_MS - 1]],
    expect: [],
  },
  {
    name: 'the turn result cancels the pending push',
    steps: [['live', 100], ['result'], ['tick', LIVE_INTERVAL_MS * 3]],
    expect: [],
  },
  {
    name: 'the query ending cancels the pending push',
    steps: [['live', 100], ['end'], ['tick', LIVE_INTERVAL_MS * 3]],
    expect: [],
  },
  {
    name: 'a figure with no window carries an unknown window, never a default',
    steps: [['live', 100, 0], ['tick', LIVE_INTERVAL_MS]],
    expect: [{ used: 100, window: 0 }],
  },
];

THROTTLE_ROWS.forEach(function (row) {
  test('lr-0087f7: live context throttle: ' + row.name, async function (t) {
    mock.timers.enable({ apis: ['setTimeout'] });
    t.after(function () { mock.timers.reset(); });
    var h = await makeLiveProcessor();
    row.steps.forEach(function (step) {
      if (step[0] === 'live') {
        h.processor.processSDKMessage(h.session, { yokeType: 'context_live', used: step[1], contextWindow: step.length > 2 ? step[2] : 272000 });
      } else if (step[0] === 'tick') {
        mock.timers.tick(step[1]);
      } else if (step[0] === 'result') {
        h.processor.processSDKMessage(h.session, { yokeType: 'result', subtype: 'success', cost: null, usage: null, modelUsage: null, sessionId: null });
      } else if (step[0] === 'end') {
        h.processor.cancelLiveContext(h.session);
      }
    });
    var got = h.liveSent().map(function (m) { return { used: m.used, window: m.window }; });
    assert.deepEqual(got, row.expect);
    // Live only: never recorded into the session history.
    assert.equal(h.recorded.filter(function (m) { return m.type === 'context_live'; }).length, 0);
  });
});

test('lr-0087f7: sessions throttle independently', async function (t) {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(function () { mock.timers.reset(); });
  var h = await makeLiveProcessor();
  var other = Object.assign({}, h.session, { localId: 's2' });
  h.processor.processSDKMessage(h.session, { yokeType: 'context_live', used: 1, contextWindow: 10 });
  h.processor.processSDKMessage(other, { yokeType: 'context_live', used: 2, contextWindow: 10 });
  h.processor.cancelLiveContext(h.session);
  mock.timers.tick(LIVE_INTERVAL_MS);
  assert.deepEqual(h.liveSent().map(function (m) { return m.used; }), [2]);
});

test('lr-0087f7: a context_live message moves the shared fill; the result then replaces it; replay ignores it', async function () {
  var messages = await import('../lib/public/modules/app-messages.js');
  createStore({ replayingHistory: false, richContextUsage: null });
  appPanels.resetContextData();

  messages.processMessage({ type: 'context_live', used: 5000, window: 272000 });
  var fill = getEffectiveContextFill();
  assert.deepEqual({ used: fill.used, win: fill.win }, { used: 5000, win: 272000 });

  // No vendor window: unknown (0), not a default.
  messages.processMessage({ type: 'context_live', used: 6000 });
  fill = getEffectiveContextFill();
  assert.deepEqual({ used: fill.used, win: fill.win }, { used: 6000, win: 0 });

  // An unusable figure changes nothing.
  messages.processMessage({ type: 'context_live', used: 0, window: 272000 });
  messages.processMessage({ type: 'context_live', used: 'x', window: 272000 });
  assert.equal(getEffectiveContextFill().used, 6000);

  // The turn-end result is authoritative.
  accumulateContext(null, { input_tokens: 7000, output_tokens: 1 }, { m: { contextWindow: 272000 } }, 7000);
  fill = getEffectiveContextFill();
  assert.deepEqual({ used: fill.used, win: fill.win }, { used: 7000, win: 272000 });

  // Replay: ignored.
  createStore({ replayingHistory: true, richContextUsage: null });
  messages.processMessage({ type: 'context_live', used: 9999, window: 272000 });
  assert.equal(getEffectiveContextFill().used, 7000);
});
