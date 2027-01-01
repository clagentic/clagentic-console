// Every display that used to branch on a shipped agent's id reads the agent's
// registry fields or capabilities instead. One table of agents, one test per
// display: the two shipped agents show what they showed before this change, and
// a fake agent whose id is neither shows its own declared values. The registry
// message is the real server one (the fake is registered with the real
// registry), applied to the real client modules.
//
// A structural row keeps lib/public free of agent-id comparisons: the seed in
// vendor-registry.js is the only place the two shipped ids may be written.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

var require = createRequire(import.meta.url);
var here = path.dirname(fileURLToPath(import.meta.url));
var PUBLIC_DIR = path.join(here, '..', 'lib', 'public');

var created = [];
var elementsById = {};

function makeFakeElement(tag) {
  var classes = new Set();
  var el = {
    tagName: tag || 'div',
    style: {},
    children: [],
    classList: {
      add: function (c) { classes.add(c); },
      remove: function (c) { classes.delete(c); },
      toggle: function (c, on) { if (on === false || (on === undefined && classes.has(c))) classes.delete(c); else classes.add(c); },
      contains: function (c) { return classes.has(c); },
    },
    appendChild: function (c) { this.children.push(c); return c; },
    removeChild: function () {},
    remove: function () {},
    setAttribute: function () {},
    getAttribute: function () { return null; },
    addEventListener: function (type, fn) { (this._listeners = this._listeners || {})[type] = fn; },
    removeEventListener: function () {},
    querySelector: function () { return makeFakeElement(); },
    querySelectorAll: function () { return []; },
    getBoundingClientRect: function () { return { width: 0, height: 0, top: 0, left: 0 }; },
    closest: function () { return null; },
    insertBefore: function (c) { this.children.push(c); return c; },
    removeAttribute: function () {},
    focus: function () {},
    textContent: '',
    innerHTML: '',
    className: '',
    dataset: {},
  };
  created.push(el);
  return el;
}

var topBarActions = makeFakeElement();
var statusArea = makeFakeElement();

global.document = {
  addEventListener: function () {},
  removeEventListener: function () {},
  createElement: makeFakeElement,
  getElementById: function (id) {
    if (!elementsById[id]) elementsById[id] = makeFakeElement();
    return elementsById[id];
  },
  querySelector: function (sel) {
    if (sel === '#top-bar .top-bar-actions') return topBarActions;
    if (sel === '.title-bar-content .status') return statusArea;
    return null;
  },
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

var FAKE_ID = 'acme';
var registry = require('../lib/yoke').registry;
var claudeCaps = require('../lib/yoke/adapters/claude-capabilities').claudeCapabilities();
var message = require('../lib/vendor-registry-message');

// The fake declares the opposite of the Claude set on every display key, so a
// display that still reads a shipped id behaves like the wrong agent.
registry.register({
  id: FAKE_ID,
  displayName: 'Acme Agent',
  icon: '/acme-avatar.png',
  resumeCommand: 'acme-agent continue {sessionId}',
  usage: { href: 'https://acme.example/usage', title: 'Check usage on Acme' },
  accentColor: '#123456',
  priority: 99,
  binaryNames: ['acme-agent'],
  probeInstalled: function () { return true; },
  checkAuth: function () { return true; },
  installHint: 'Install acme-agent.',
  loginCommand: 'acme-agent signin',
  osUsersSupported: false,
  needsRuntimeEnv: false,
  ownedEnvNames: [],
  nativeInstructionFiles: [],
  interruptMessage: 'Stopped.',
  capabilities: Object.assign({}, claudeCaps, {
    effortLevels: ['zeta', 'omega'],
    costReporting: false,
    rateLimitScheduling: false,
    modelFamilyAliases: false,
  }),
  createAdapter: function () { throw new Error('not created'); },
});

var VR = await import('../lib/public/modules/vendor-registry.js');
var storeMod = await import('../lib/public/modules/store.js');
var panels = await import('../lib/public/modules/app-panels.js');
var rateLimit = await import('../lib/public/modules/app-rate-limit.js');
var rateLimitState = await import('../lib/public/modules/rate-limit-state.js');
var header = await import('../lib/public/modules/app-header.js');
var mention = await import('../lib/public/modules/mention.js');
var fbHistory = await import('../lib/public/modules/filebrowser-history.js');

// What each agent shows. Claude and Codex are the values main showed.
var AGENTS = {
  claude: {
    name: 'Claude Code',
    resume: 'claude --resume S1',
    usageHref: 'https://claude.ai/settings/usage',
    usageTitle: 'Check usage on claude.ai',
    effort: ['low', 'medium', 'high', 'xhigh', 'max'],
    cost: '$1.5000',
    schedules: true,
    color: '#cc785c',
  },
  codex: {
    name: 'Codex',
    resume: 'codex resume S1',
    usageHref: 'https://chatgpt.com/admin/usage',
    usageTitle: 'Check usage on ChatGPT',
    effort: ['minimal', 'low', 'medium', 'high', 'xhigh'],
    cost: 'N/A',
    schedules: false,
    color: '#10a37f',
  },
};
AGENTS[FAKE_ID] = {
  name: 'Acme Agent',
  resume: 'acme-agent continue S1',
  usageHref: 'https://acme.example/usage',
  usageTitle: 'Check usage on Acme',
  effort: ['zeta', 'omega'],
  cost: 'N/A',
  schedules: false,
  color: '#123456',
};

function applyRegistry() {
  var msg = JSON.parse(JSON.stringify(message.buildRefusedVendorRegistryMessage()));
  VR.applyVendorRegistry(msg);
}

function startOn(vendor, extra) {
  storeMod.createStore(Object.assign({ activeSessionId: 's1', currentVendor: vendor, currentModels: [], replayingHistory: false }, extra || {}));
  applyRegistry();
  rateLimitState._resetAllForTest();
  rateLimit.resetRateLimitState();
  statusArea.children = [];
  created.length = 0;
}

test.after(function () {
  registry.unregister(FAKE_ID);
});

// One test per display; each runs the check for every agent row and a failure
// names the row it came from.
function displayTest(name, check) {
  test(name, function () {
    Object.keys(AGENTS).forEach(function (id) {
      try {
        check(id, AGENTS[id]);
      } catch (err) {
        err.message = '[row ' + id + '] ' + err.message;
        throw err;
      }
    });
  });
}

(function () {

  displayTest('effort levels come from the effortLevels capability', function (id, want) {
    startOn(id, { currentModels: [] });
    assert.deepEqual(panels.getModelEffortLevels(), want.effort);
  });

  displayTest('cost is shown or N/A by the costReporting capability', function (id, want) {
    startOn(id);
    panels.initPanels();
    panels.setSessionUsage({ cost: 1.5, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0, context: 0 });
    panels.updateUsagePanel();
    assert.equal(elementsById['usage-cost'].textContent, want.cost);
  });

  displayTest('the resume command is the registry template', function (id, want) {
    startOn(id, { cliSessionId: 'S1' });
    assert.equal(VR.resumeCommandFor(id, 'S1'), want.resume);
    header.closeSessionInfoPopover();
    header.initHeader();
    elementsById['header-info-btn']._listeners.click({ stopPropagation: function () {} });
    var rows = created.map(function (el) { return el.innerHTML; }).filter(function (html) { return html.indexOf('>Resume<') !== -1; });
    assert.equal(rows.length, 1, 'one Resume row is drawn');
    assert.ok(rows[0].indexOf('>' + want.resume + '<') !== -1, 'the row carries ' + want.resume);
  });

  displayTest('the rate-limit pill links the usage page the registry declares', function (id, want) {
    startOn(id);
    rateLimit.handleRateLimitEvent({ status: 'allowed_warning', resetsAt: Date.now() + 60000, rateLimitType: 'five_hour', utilization: 0.5, localId: 's1' });
    assert.ok(statusArea.children[0].innerHTML.indexOf('href="' + want.usageHref + '"') !== -1);
  });

  displayTest('the top-bar usage link carries the declared href, title, avatar and name', function (id, want) {
    startOn(id);
    topBarActions.children = [];
    rateLimit.updateRateLimitUsage({ localId: 's1' });
    var link = topBarActions.children[0];
    assert.equal(link.href, want.usageHref);
    assert.equal(link.title, want.usageTitle);
    assert.ok(link.innerHTML.indexOf('alt="' + want.name + '"') !== -1);
    assert.ok(link.innerHTML.indexOf('src="' + VR.VENDOR_AVATARS[id] + '"') !== -1);
  });

  displayTest('a rejection arms scheduling only when rateLimitScheduling is declared', function (id, want) {
    startOn(id);
    rateLimit.handleRateLimitEvent({ status: 'rejected', resetsAt: Date.now() + 600000, rateLimitType: 'five_hour', blocksCurrentModel: true, localId: 's1' });
    var timer = rateLimitState.getRateLimitResetTimer('s1');
    assert.equal(!!timer, want.schedules);
    if (timer) clearTimeout(timer);
  });

  displayTest('the @mention menu lists the other agents, drawn from the registry', function (id, want) {
    startOn(id);
    mention.initMention({ allUsers: function () { return []; }, myUserId: function () { return null; }, inputEl: makeFakeElement() });
    mention.showMentionMenu('');
    var html = elementsById['mention-menu'].innerHTML;
    assert.equal(html.indexOf('data-idx="') !== -1, true);
    assert.equal(html.indexOf('Plain ' + want.name + ', no persona') === -1, true, 'the session\'s own agent is not offered');
    Object.keys(AGENTS).filter(function (other) { return other !== id; }).forEach(function (other) {
      assert.ok(html.indexOf('>' + AGENTS[other].name) !== -1, AGENTS[other].name + ' is offered');
      assert.ok(html.indexOf('background:' + AGENTS[other].color) !== -1, AGENTS[other].name + ' has its colour');
    });
  });

  displayTest('the file history badge names the session agent', function (id, want) {
    startOn(id);
    elementsById['file-viewer-body'] = makeFakeElement();
    fbHistory.resetHistoryState();
    fbHistory.handleFileHistory({ path: null, entries: [{ source: 'session', toolName: 'Write', timestamp: 1 }, { source: 'session', toolName: 'Edit', timestamp: 2 }] });
    fbHistory.toggleHistoryPanel();
    var badges = created.filter(function (el) { return el.className === 'file-history-badge'; }).map(function (el) { return el.textContent; });
    assert.deepEqual(badges, [want.name + ' Write', want.name + ' Edit']);
  });
})();

test('a registry value is escaped where it is written into markup', function () {
  startOn('claude');
  var hostile = '"><img src=x onerror=alert(1)>';
  VR.applyVendorRegistry({
    vendors: [{
      id: 'claude', displayName: 'Claude Code', icon: hostile, capabilities: {},
      usage: { href: hostile, title: 'Check usage' }, accentColor: hostile,
    }],
  });
  topBarActions.children = [];
  rateLimit.updateRateLimitUsage({ localId: 's1' });
  rateLimit.handleRateLimitEvent({ status: 'allowed_warning', resetsAt: Date.now() + 60000, rateLimitType: 'five_hour', localId: 's1' });
  var written = topBarActions.children[0].innerHTML + statusArea.children[0].innerHTML;
  assert.equal(written.indexOf('<img src=x') === -1, true, 'no raw markup from a registry value');
  assert.equal(written.indexOf('&quot;&gt;&lt;img src=x') !== -1, true, 'the value is present, escaped');
  mention.initMention({ allUsers: function () { return []; }, myUserId: function () { return null; }, inputEl: makeFakeElement() });
  storeMod.store.set({ currentVendor: 'other' });
  mention.showMentionMenu('');
  assert.equal(elementsById['mention-menu'].innerHTML.indexOf('<img src=x') === -1, true, 'mention menu: no raw markup');
  assert.equal(elementsById['mention-menu'].innerHTML.indexOf('style="background:"><img') === -1, true, 'mention menu: colour stays inside its attribute');
});

test('before the registry arrives, an agent is answered from its own seed, not the live session of another', function () {
  storeMod.createStore({ currentVendor: 'claude', vendorCapabilities: { modelFamilyAliases: true, rateLimitScheduling: true }, vendorRegistry: [] });
  assert.equal(VR.capabilityOf('claude', 'modelFamilyAliases'), true, 'the session\'s own agent');
  assert.equal(VR.capabilityOf('codex', 'modelFamilyAliases'), false, 'another agent: its own seed');
  assert.equal(VR.capabilityOf('codex', 'rateLimitScheduling'), false, 'another agent: its own seed');
});

test('no agent id is compared or used as a behaviour key in lib/public outside the registry seed', function () {
  var offenders = [];
  (function walk(dir) {
    fs.readdirSync(dir, { withFileTypes: true }).forEach(function (entry) {
      var full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === 'vendor' ? null : walk(full);
      if (!entry.name.endsWith('.js') || entry.name === 'vendor-registry.js' || entry.name === 'theme-prefs.js') return;
      fs.readFileSync(full, 'utf8').split('\n').forEach(function (line, i) {
        if (/['"](claude|codex)['"]/.test(line) || /^\s*(claude|codex)\s*:/.test(line)) offenders.push(path.relative(PUBLIC_DIR, full) + ':' + (i + 1) + ' ' + line.trim());
      });
    });
  })(PUBLIC_DIR);
  assert.deepEqual(offenders, []);
});

test('registry validation: a descriptor display field of the wrong shape is refused', function () {
  var base = { id: 'bad', displayName: 'Bad', priority: 98, binaryNames: ['bad'], probeInstalled: function () { return true; }, checkAuth: function () { return true; }, installHint: 'x', loginCommand: 'x', osUsersSupported: false, needsRuntimeEnv: false, ownedEnvNames: [], nativeInstructionFiles: [], interruptMessage: 'x', capabilities: {}, createAdapter: function () {} };
  var title = 'Check usage';
  [
    { resumeCommand: 'bad resume' },
    { usage: { href: 'https://bad.example' } },
    { usage: { href: 'javascript:alert(1)', title: title } },
    { usage: { href: 'data:text/html,x', title: title } },
    { usage: { href: 'ftp://bad.example/usage', title: title } },
    { usage: { href: '/relative/usage', title: title } },
    { usage: { href: 'not a url', title: title } },
    { accentColor: '' },
    { accentColor: 'red; background:url(x)' },
    { accentColor: '#12' },
    { accentColor: '#12345g' },
    { accentColor: 'url(x)' },
    { accentColor: 'rgb(1,2,3);x' },
    { accentColor: 'rgb(a,b,c)' },
    { accentColor: '"#fff"' },
    { accentColor: 'red' },
    { optionalFeatures: new Array(1) },
  ].forEach(function (extra) {
    assert.throws(function () { registry.register(Object.assign({}, base, extra)); }, /\[YOKE\] Vendor descriptor 'bad'/, 'refused: ' + JSON.stringify(extra));
    assert.equal(registry.isKnown('bad'), false, 'not registered: ' + JSON.stringify(extra));
  });
  ['#abc', '#aabbcc', 'rgb(1, 2, 3)', 'hsl(10 20% 30%)', 'hsl(10, 20%, 30%)'].forEach(function (color) {
    registry.register(Object.assign({}, base, { accentColor: color, usage: { href: 'http://ok.example/u', title: title } }));
    assert.equal(registry.isKnown('bad'), true, 'accepted: ' + color);
    registry.unregister('bad');
  });
});
