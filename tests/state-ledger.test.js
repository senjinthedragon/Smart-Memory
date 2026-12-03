// Tests for editing state cards by hand.
//
// Needs the stub loader (see tests/st-stub/register.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { host, resetHost } from './st-stub/host.mjs';
import { MODULE_NAME, META_KEY } from '../constants.js';
import { defaultSettings } from '../settings-defaults.js';
import { getStateCard, replaceStateCard, loadStateLedger } from '../state-ledger.js';

function setup() {
  resetHost();
  host.extension_settings[MODULE_NAME] = { ...structuredClone(defaultSettings), enabled: true };
  host.chatMetadata[META_KEY] = {};
}

test('saving a state card with a field emptied removes that field', async () => {
  setup();
  await replaceStateCard('Elara', 'character', {
    location: 'the forge',
    injuries: 'burned left hand',
  });

  // The editor sends every field, the emptied one as an empty string.
  await replaceStateCard('Elara', 'character', { location: 'the harbour', injuries: '  ' });

  assert.deepEqual(getStateCard('Elara', 'character'), { location: 'the harbour' });
});

test('a state card with every field emptied is removed', async () => {
  setup();
  await replaceStateCard('Elara', 'character', { location: 'the forge' });

  await replaceStateCard('Elara', 'character', { location: '', injuries: '' });

  assert.equal(getStateCard('Elara', 'character'), null);
  assert.deepEqual(loadStateLedger(), {});
});

test('saving an empty card for an entity without one stores nothing', async () => {
  setup();
  const saves = host.saves.metadata;

  await replaceStateCard('Finn', 'character', { location: '' });

  assert.deepEqual(loadStateLedger(), {});
  assert.equal(host.saves.metadata, saves);
});
