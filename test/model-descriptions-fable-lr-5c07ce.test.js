// Fable picker rows show only the vendor-reported description. There is no
// hardcoded description text in the client: a fable model the vendor sent no
// description for shows none.

import { test } from 'node:test';
import assert from 'node:assert/strict';

function makeFakeElement(tag) {
  var children = [];
  return {
    tagName: tag,
    className: '',
    textContent: '',
    dataset: {},
    style: {},
    children: children,
    innerHTML: '',
    appendChild: function (child) { children.push(child); return child; },
    setAttribute: function () {},
    addEventListener: function () {},
    querySelectorAll: function () { return []; },
    classList: { add: function () {}, remove: function () {}, toggle: function () {}, contains: function () { return false; } },
  };
}

function installFakeDom() {
  var byId = {};
  global.document = {
    createElement: function (tag) { return makeFakeElement(tag); },
    getElementById: function (id) {
      if (!byId[id]) byId[id] = makeFakeElement('div');
      return byId[id];
    },
  };
  global.lucide = { createIcons: function () {} };
  return byId;
}

test.afterEach(function () {
  delete global.document;
  delete global.lucide;
});

function descsOf(byId, value) {
  var row = byId['ps-model-list'].children.filter(function (c) { return c.dataset && c.dataset.model === value; })[0];
  return row.children.filter(function (c) { return c.className === 'settings-model-desc'; });
}

test('a fable model with a vendor description shows that description, for the live value shape (versioned ID with beta suffix)', async () => {
  var mod = await import('../lib/public/modules/settings-defaults.js');
  var byId = installFakeDom();
  mod.renderModelList('ps', {
    models: [{ value: 'claude-fable-5[1m]', displayName: 'Fable', isLatest: true, description: 'Fable 5 vendor text' }],
    currentModel: '',
    sendMsg: function () {},
    modelMsgType: 'set_project_default_model',
  });
  var descs = descsOf(byId, 'claude-fable-5[1m]');
  assert.equal(descs.length, 1);
  assert.equal(descs[0].textContent, 'Fable 5 vendor text');
});

test('a fable model with no vendor description shows none, and no hardcoded table is exported', async () => {
  var mod = await import('../lib/public/modules/settings-defaults.js');
  var byId = installFakeDom();
  mod.renderModelList('ps', {
    models: [{ value: 'fable', displayName: 'Fable', isLatest: true }],
    currentModel: '',
    sendMsg: function () {},
    modelMsgType: 'set_project_default_model',
  });
  assert.equal(descsOf(byId, 'fable').length, 0);
  assert.equal(mod.MODEL_DESCRIPTIONS, undefined);
  assert.equal(mod.getModelDesc, undefined);
});
