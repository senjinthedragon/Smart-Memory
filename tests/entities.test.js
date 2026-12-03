// Tests for the entity operations behind the entity panel.
//
// Needs the stub loader (see tests/st-stub/register.mjs). The point of these
// is that every operation acts on both registries: the same entity is stored
// in the character's long-term registry and in the chat's session registry,
// with a different id in each.

import test from 'node:test';
import assert from 'node:assert/strict';
import { host, resetHost } from './st-stub/host.mjs';
import { MODULE_NAME, META_KEY } from '../constants.js';
import { defaultSettings } from '../settings-defaults.js';
import {
  loadCharacterEntityRegistry,
  saveCharacterEntityRegistry,
  loadSessionEntityRegistry,
  saveSessionEntityRegistry,
  reconcileEntityRegistry,
} from '../graph-migration.js';
import { loadCharacterMemories, saveCharacterMemories } from '../longterm.js';
import { loadSessionMemories, saveSessionMemories } from '../session.js';
import { getStateCard, replaceStateCard } from '../state-ledger.js';
import { listEntities, retypeEntity, deleteEntity, mergeEntities } from '../entities.js';
import { describeLastSeen } from '../ui-entities.js';
import { state } from '../pipeline-state.js';

const entity = (id, name, type, memoryIds, lastSeen = 1) => ({
  id,
  name,
  type,
  aliases: [],
  memory_ids: memoryIds,
  last_seen: lastSeen,
});
const memory = (id, content, entities) => ({ id, type: 'fact', content, entities, ts: 1 });

/**
 * A character with two entities in the long-term registry and a chat whose
 * session registry holds one of them again plus one of its own.
 */
async function setup() {
  resetHost();
  host.extension_settings[MODULE_NAME] = { ...structuredClone(defaultSettings), enabled: true };
  host.chatMetadata[META_KEY] = {};
  saveCharacterEntityRegistry('Elara', [
    entity('lt-mira', 'Mira', 'object', ['lm1'], 3),
    entity('lt-port', 'Port Varen', 'place', ['lm2'], 2),
  ]);
  saveCharacterMemories('Elara', [
    memory('lm1', 'Mira keeps the forge ledger.', ['lt-mira']),
    memory('lm2', 'Port Varen lies on the south coast.', ['lt-port']),
  ]);
  await saveSessionEntityRegistry([
    entity('s-mira', 'Mira', 'object', ['sm1'], 7),
    entity('s-smith', 'The Smith', 'character', ['sm2'], 6),
  ]);
  await saveSessionMemories([
    memory('sm1', 'Mira arrived at dusk.', ['s-mira']),
    memory('sm2', 'The Smith watched from the door.', ['s-smith']),
  ]);
}

const rows = () => listEntities('Elara').map((e) => `${e.name}|${e.type}`);
const row = (name, type) => listEntities('Elara').find((e) => e.name === name && e.type === type);

test('an entity stored in both registries is one row with the memories of both', async () => {
  await setup();

  assert.deepEqual(rows(), ['Mira|object', 'The Smith|character', 'Port Varen|place']);
  assert.deepEqual(row('Mira', 'object').memory_ids, ['lm1', 'sm1']);
  assert.equal(row('Mira', 'object').last_seen, 7);
});

test('retyping changes the entity in both registries and takes its state card along', async () => {
  await setup();
  await replaceStateCard('Mira', 'object', { location: 'the forge' });

  await retypeEntity('Elara', row('Mira', 'object'), 'character');

  // Still one row: with only one copy retyped the entity would show twice.
  assert.deepEqual(rows(), ['Mira|character', 'The Smith|character', 'Port Varen|place']);
  assert.equal(
    loadCharacterEntityRegistry('Elara').find((e) => e.id === 'lt-mira').type,
    'character',
  );
  assert.equal(loadSessionEntityRegistry().find((e) => e.id === 's-mira').type, 'character');
  assert.deepEqual(getStateCard('Mira', 'character'), { location: 'the forge' });
  assert.equal(getStateCard('Mira', 'object'), null);
});

test('retyping to a type that cannot have a state card drops the card', async () => {
  await setup();
  await replaceStateCard('Mira', 'object', { location: 'the forge' });

  await retypeEntity('Elara', row('Mira', 'object'), 'concept');

  assert.equal(getStateCard('Mira', 'concept'), null);
  assert.equal(getStateCard('Mira', 'object'), null);
});

test('deleting removes the entity from both registries and it does not come back', async () => {
  await setup();
  await replaceStateCard('Mira', 'object', { location: 'the forge' });

  await deleteEntity('Elara', row('Mira', 'object'));

  assert.deepEqual(rows(), ['The Smith|character', 'Port Varen|place']);
  // The memories stay and no longer refer to the entity.
  assert.deepEqual(loadCharacterMemories('Elara').find((m) => m.id === 'lm1').entities, []);
  assert.deepEqual(loadSessionMemories().find((m) => m.id === 'sm1').entities, []);
  assert.equal(getStateCard('Mira', 'object'), null);
});

test('merging folds the source into the target in each registry', async () => {
  await setup();
  // The Smith turns out to be Mira. Mira is in both registries, The Smith
  // only in the session one.
  await retypeEntity('Elara', row('Mira', 'object'), 'character');

  await mergeEntities('Elara', row('The Smith', 'character'), row('Mira', 'character'));

  assert.deepEqual(rows(), ['Mira|character', 'Port Varen|place']);
  const session = loadSessionEntityRegistry();
  assert.equal(session.length, 1);
  assert.deepEqual(session[0].aliases, ['The Smith']);
  assert.deepEqual(session[0].memory_ids, ['sm1', 'sm2']);
  // The session memory about The Smith now refers to the session copy of Mira.
  assert.deepEqual(loadSessionMemories().find((m) => m.id === 'sm2').entities, ['s-mira']);
  // The long-term registry never had The Smith. It learns the name, so a
  // later mention does not create The Smith again there.
  assert.deepEqual(loadCharacterEntityRegistry('Elara').find((e) => e.id === 'lt-mira').aliases, [
    'The Smith',
  ]);
});

test('merging into an entity the registry does not hold renames the source there', async () => {
  await setup();

  // Port Varen exists only in the long-term registry, The Smith only in the
  // session registry.
  await mergeEntities('Elara', row('The Smith', 'character'), row('Port Varen', 'place'));

  assert.deepEqual(rows(), ['Mira|object', 'Port Varen|place']);
  const sessionCopy = loadSessionEntityRegistry().find((e) => e.id === 's-smith');
  assert.equal(sessionCopy.name, 'Port Varen');
  assert.equal(sessionCopy.type, 'place');
  assert.deepEqual(sessionCopy.aliases, ['The Smith']);
  // No memory refers to an id from the other registry.
  assert.deepEqual(loadSessionMemories().find((m) => m.id === 'sm2').entities, ['s-smith']);
  assert.deepEqual(row('Port Varen', 'place').memory_ids, ['lm2', 'sm2']);
});

test('merging keeps one state card: the target card unless the source card is chosen', async () => {
  await setup();
  await replaceStateCard('Mira', 'object', { location: 'the forge', condition: 'worn' });
  await replaceStateCard('Port Varen', 'place', { hazards: 'fog' });

  await mergeEntities('Elara', row('Mira', 'object'), row('Port Varen', 'place'));
  assert.deepEqual(getStateCard('Port Varen', 'place'), { hazards: 'fog' });
  assert.equal(getStateCard('Mira', 'object'), null);

  await setup();
  await replaceStateCard('Mira', 'object', { location: 'the forge', condition: 'worn' });
  await replaceStateCard('Port Varen', 'place', { hazards: 'fog' });

  await mergeEntities('Elara', row('Mira', 'object'), row('Port Varen', 'place'), 'source');
  // The chosen card replaces the other. The two are not mixed.
  assert.deepEqual(getStateCard('Port Varen', 'place'), {
    location: 'the forge',
    condition: 'worn',
  });
});

test('merging moves the only state card to the target, or drops it if the target cannot have one', async () => {
  await setup();
  await replaceStateCard('Mira', 'object', { location: 'the forge' });

  await mergeEntities('Elara', row('Mira', 'object'), row('Port Varen', 'place'));
  assert.deepEqual(getStateCard('Port Varen', 'place'), { location: 'the forge' });

  await setup();
  await replaceStateCard('Mira', 'object', { location: 'the forge' });
  await retypeEntity('Elara', row('Port Varen', 'place'), 'concept');

  await mergeEntities('Elara', row('Mira', 'object'), row('Port Varen', 'concept'));
  assert.equal(getStateCard('Port Varen', 'concept'), null);
  assert.equal(getStateCard('Mira', 'object'), null);
});

test('without a character only the session registry is touched', async () => {
  await setup();

  await deleteEntity(null, { name: 'Mira', type: 'object' });

  assert.equal(
    loadSessionEntityRegistry().some((e) => e.name === 'Mira'),
    false,
  );
  assert.equal(
    loadCharacterEntityRegistry('Elara').some((e) => e.name === 'Mira'),
    true,
  );
});

test('listEntities: last seen is a message number in this chat or a date, never a mix', async () => {
  resetHost();
  host.extension_settings[MODULE_NAME] = { ...structuredClone(defaultSettings), enabled: true };
  host.chatMetadata[META_KEY] = {};
  const older = Date.UTC(2026, 10, 1);
  const newer = older + 86400000;
  saveCharacterEntityRegistry('Elara', [entity('e1', 'Mara', 'character', ['lt1'], 3)]);
  saveCharacterMemories('Elara', [
    { ...memory('lt1', 'Mara guards the gate.', ['e1']), ts: older },
  ]);
  await saveSessionEntityRegistry([entity('e2', 'Finn', 'character', ['s1'], 12)]);
  await saveSessionMemories([{ ...memory('s1', 'Finn lost the ledger.', ['e2']), ts: newer }]);

  const list = listEntities('Elara');
  // Newest memory first.
  assert.deepEqual(
    list.map((e) => e.name),
    ['Finn', 'Mara'],
  );
  const finn = list.find((e) => e.name === 'Finn');
  const mara = list.find((e) => e.name === 'Mara');
  // Finn came up in this chat: a message number.
  assert.equal(finn.last_seen, 12);
  assert.equal(describeLastSeen(finn), 'msg #12');
  // Mara is only known from other chats: their message numbers mean nothing
  // here, so the date of her newest memory is shown.
  assert.equal(mara.last_seen, null);
  assert.equal(mara.last_seen_ts, older);
  assert.equal(describeLastSeen(mara), new Date(older).toLocaleDateString());
});

test('reconcile: a clock time is never stored as a message index', () => {
  const now = Date.UTC(2026, 11, 3);
  const memories = [
    { id: 'm1', content: 'Mara guards the gate.', ts: now, entities: ['e1'] },
    {
      id: 'm2',
      content: 'Mara sleeps little.',
      ts: now,
      entities: ['e1'],
      source_messages: [[20, 27]],
    },
  ];
  // What the old code left behind: the memory's timestamp as "last seen".
  const registry = [
    {
      id: 'e1',
      name: 'Mara',
      type: 'character',
      aliases: [],
      memory_ids: ['m1', 'm2'],
      first_seen: 4,
      last_seen: now,
    },
  ];
  reconcileEntityRegistry(registry, memories);
  assert.equal(registry[0].last_seen, 27);

  // No linked memory knows its place in the chat: the broken value is replaced.
  const bare = [{ id: 'm1', content: 'Mara guards the gate.', ts: now, entities: ['e1'] }];
  const broken = [
    {
      id: 'e1',
      name: 'Mara',
      type: 'character',
      aliases: [],
      memory_ids: ['m1'],
      first_seen: 4,
      last_seen: now,
    },
  ];
  reconcileEntityRegistry(broken, bare);
  assert.equal(broken[0].last_seen, 4);
});

test('a chat switch while an entity change is being saved leaves the new chat alone', async () => {
  await setup();
  await replaceStateCard('Mira', 'object', { location: 'the forge' });
  const otherChat = {
    [META_KEY]: {
      sessionMemories: [memory('other1', 'Mira is a ship in this chat.', [])],
      state_ledger: { 'object:mira': { location: 'the harbour' } },
    },
  };
  // The user opens another chat while the first save is on its way.
  let switched = false;
  host.onSaveMetadata = async () => {
    if (switched) return;
    switched = true;
    // A switch cannot happen inside the call that starts a save, only while
    // the save is awaited.
    await new Promise((resolve) => setTimeout(resolve, 0));
    host.chatMetadata = structuredClone(otherChat);
    state.chatLoadId++;
  };

  await deleteEntity('Elara', { name: 'Mira', type: 'object' });

  assert.ok(switched);
  // Nothing of the chat that was left has been written into the one now open.
  assert.deepEqual(host.chatMetadata, otherChat);
});
