// Tests for the arc operations behind the panel's row buttons.
//
// Needs the stub loader (see tests/st-stub/register.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { host, resetHost } from './st-stub/host.mjs';
import { scriptedModel, tasks } from './st-stub/model.mjs';
import { MODULE_NAME, META_KEY } from '../constants.js';
import { defaultSettings } from '../settings-defaults.js';
import { state } from '../pipeline-state.js';
import {
  loadArcs,
  saveArcs,
  deleteArc,
  resolveArcWithSummary,
  loadArcSummaries,
  loadPersistentArcs,
  savePersistentArcs,
  loadGroupPersistentArcs,
  saveGroupPersistentArcs,
} from '../arcs.js';

const FORGE_ARC = 'Elara has promised to reforge the broken blade before the winter fair.';
const DEBT_ARC = 'Finn still owes the harbour master forty silver.';

function setup() {
  resetHost();
  host.extension_settings[MODULE_NAME] = {
    ...structuredClone(defaultSettings),
    enabled: true,
    source: 'main',
    embedding_enabled: false,
  };
  host.chatMetadata[META_KEY] = {};
}

/** What a chat switch does to the open chat, as far as these functions see it. */
function switchChat() {
  state.chatLoadId += 1;
  host.chatId = 'chat-2';
  host.chatMetadata = { [META_KEY]: {} };
}

test('resolving an arc writes one summary, however often the button is pressed', async () => {
  setup();
  await saveArcs([{ content: FORGE_ARC, ts: 1 }]);
  const calls = scriptedModel({ 'arc-summary': 'Elara reforged the blade in time for the fair.' });

  // The row stays on screen until the model has answered, so a second click
  // arrives with the same position.
  const [first, second] = await Promise.all([
    resolveArcWithSummary(0, 'Elara'),
    resolveArcWithSummary(0, 'Elara'),
  ]);

  assert.deepEqual([first, second].sort(), [false, true]);
  assert.deepEqual(tasks(calls), ['arc-summary']);
  assert.equal(loadArcSummaries().length, 1);
  assert.equal(loadArcs()[0].resolved, true);
});

test('a summary that arrives after a chat switch is not filed in the other chat', async () => {
  setup();
  await saveArcs([{ content: FORGE_ARC, ts: 1 }]);
  scriptedModel({
    'arc-summary': () => {
      switchChat();
      return 'Elara reforged the blade in time for the fair.';
    },
  });

  const written = await resolveArcWithSummary(0, 'Elara');

  assert.equal(written, false);
  assert.deepEqual(host.chatMetadata[META_KEY], {}, 'the chat that is open now is untouched');
});

test('deleting a pinned arc in a solo chat also unpins it from the character', async () => {
  setup();
  await saveArcs([
    { content: FORGE_ARC, ts: 1, persistent: true },
    { content: DEBT_ARC, ts: 2 },
  ]);
  savePersistentArcs('Elara', [{ content: FORGE_ARC, ts: 1, persistent: true }]);

  await deleteArc(0, 'Elara');

  assert.deepEqual(
    loadArcs().map((a) => a.content),
    [DEBT_ARC],
  );
  assert.deepEqual(loadPersistentArcs('Elara'), []);
});

test('deleting a pinned arc in a group chat also unpins it from the group', async () => {
  setup();
  host.groupId = 'group-1';
  await saveArcs([{ content: FORGE_ARC, ts: 1, persistent: true }]);
  saveGroupPersistentArcs('group-1', [
    { content: FORGE_ARC, ts: 1, persistent: true },
    { content: DEBT_ARC, ts: 2, persistent: true },
  ]);

  // In a group chat the panel has no single character to name.
  await deleteArc(0, null, 'group-1');

  assert.deepEqual(loadArcs(), []);
  // Left in the group's pinned arcs, it would be merged back into the chat
  // the next time the chat is opened.
  assert.deepEqual(
    loadGroupPersistentArcs('group-1').map((a) => a.content),
    [DEBT_ARC],
  );
});

test('deleting a pinned arc leaves a similar pinned thread alone', async () => {
  setup();
  // Close enough in wording to count as duplicates by word overlap.
  const first = 'Finn still owes the harbour master forty silver for the lost ledger.';
  const second = 'Finn still owes the harbour master forty silver for the broken crane.';
  await saveArcs([
    { content: first, ts: 1, persistent: true },
    { content: second, ts: 2, persistent: true },
  ]);
  savePersistentArcs('Elara', [
    { content: first, ts: 1, persistent: true },
    { content: second, ts: 2, persistent: true },
  ]);

  await deleteArc(0, 'Elara');

  assert.deepEqual(
    loadPersistentArcs('Elara').map((a) => a.content),
    [second],
  );
});

test('a pinned arc that was reworded since is still found when deleted', async () => {
  setup();
  await saveArcs([
    {
      content: 'Finn still owes the harbour master forty silver, due at the fair.',
      ts: 1,
      persistent: true,
    },
  ]);
  savePersistentArcs('Elara', [
    { content: 'Finn still owes the harbour master forty silver.', ts: 1, persistent: true },
  ]);

  await deleteArc(0, 'Elara');

  assert.deepEqual(loadPersistentArcs('Elara'), []);
});
