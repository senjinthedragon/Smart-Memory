// Tests for where a character's lasting data is kept: in one store that all
// their chats share, or separately in every chat's own metadata.
//
// Needs the stub loader (see tests/st-stub/register.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { host, resetHost, settle } from './st-stub/host.mjs';
import { MODULE_NAME, META_KEY } from '../constants.js';
import { defaultSettings } from '../settings-defaults.js';
import {
  keepsMemoriesPerChat,
  setMemoriesPerChat,
  characterStoreGuard,
} from '../character-store.js';
import {
  loadCharacterMemories,
  saveCharacterMemories,
  clearCharacterMemories,
  loadRelationshipHistory,
  saveRelationshipHistory,
} from '../longterm.js';
import {
  loadCharacterEntityRegistry,
  saveCharacterEntityRegistry,
  ensureCharacterMigrated,
} from '../graph-migration.js';
import { loadPersistentArcs, savePersistentArcs } from '../arcs.js';
import { loadCanon, saveCanon } from '../canon.js';
import { loadEpistemicKnowledge, saveEpistemicKnowledge } from '../epistemic.js';

const NARRATOR = 'Narrator';

function start() {
  resetHost();
  host.extension_settings[MODULE_NAME] = structuredClone(defaultSettings);
}

/** Opens another chat with the same character: a new id and its own metadata. */
function openChat(chatId, metadata = {}) {
  host.chatId = chatId;
  host.chatMetadata = metadata;
}

const memory = (id, content, chatId, extra = {}) => ({
  id,
  type: 'fact',
  content,
  ts: 1,
  source_chat_id: chatId,
  entities: [],
  supersedes: [],
  superseded_by: null,
  contradicts: [],
  ...extra,
});

const shared = () => host.extension_settings[MODULE_NAME].characters[NARRATOR];
const own = () => host.chatMetadata[META_KEY]?.characters?.[NARRATOR];
const ids = (list) => list.map((entry) => entry.id);

/** A narrator who has told two unrelated stories into one shared store. */
function twoStories() {
  start();
  saveCharacterMemories(NARRATOR, [
    memory('ship-1', 'The Marigold lost her mast off Cape Wren.', 'chat-1', {
      entities: ['e-ship'],
    }),
    memory('ship-2', 'The captain is called Odile.', 'chat-1', {
      entities: ['e-ship'],
      superseded_by: 'mine-1',
    }),
    memory('mine-1', 'The mine at Kessel flooded in spring.', 'chat-2', {
      entities: ['e-ship', 'e-mine'],
      supersedes: ['ship-2'],
    }),
    memory('old', 'A memory from before chats were recorded.', null),
  ]);
  saveCharacterEntityRegistry(NARRATOR, [
    {
      id: 'e-ship',
      name: 'Marigold',
      type: 'object',
      aliases: [],
      memory_ids: ['ship-1', 'ship-2', 'mine-1'],
    },
    { id: 'e-mine', name: 'Kessel', type: 'place', aliases: [], memory_ids: ['mine-1'] },
  ]);
  saveRelationshipHistory(NARRATOR, { 'Odile→User': { descriptors: [], updatedAt: 1 } });
  saveCanon(NARRATOR, 'Two stories told as one.');
  savePersistentArcs(NARRATOR, [{ content: 'Find the mast.', ts: 1, persistent: true }]);
}

test('by default a character has one store that all their chats share', () => {
  twoStories();
  assert.equal(keepsMemoriesPerChat(NARRATOR), false);

  openChat('chat-2');

  assert.deepEqual(ids(loadCharacterMemories(NARRATOR)), ['ship-1', 'ship-2', 'mine-1', 'old']);
  assert.equal(loadCanon(NARRATOR).text, 'Two stories told as one.');
  assert.equal(loadPersistentArcs(NARRATOR).length, 1);
  assert.equal(own(), undefined, 'nothing is put into the chat');
});

test('per chat: a chat starts with what the character learned in that chat', async () => {
  twoStories();
  const before = structuredClone(shared());
  openChat('chat-1');

  setMemoriesPerChat(NARRATOR, true);
  const memories = loadCharacterMemories(NARRATOR);

  assert.deepEqual(ids(memories), ['ship-1', 'ship-2']);
  assert.equal(
    memories[1].superseded_by,
    null,
    'a memory replaced by one from another story is current again',
  );
  const registry = loadCharacterEntityRegistry(NARRATOR);
  assert.deepEqual(ids(registry), ['e-ship'], 'only entities these memories mention');
  assert.deepEqual(registry[0].memory_ids, ['ship-1', 'ship-2']);

  // What cannot be told apart by chat starts empty.
  assert.deepEqual(loadRelationshipHistory(NARRATOR), {});
  assert.equal(loadCanon(NARRATOR), null);
  assert.deepEqual(loadPersistentArcs(NARRATOR), []);

  assert.deepEqual(shared(), before, 'the shared store is not touched');
  await settle();
  assert.ok(host.saves.metadata > 0, 'the chat is saved with its new store');
});

test('per chat: each chat gets its own, and a new chat starts empty', () => {
  twoStories();
  setMemoriesPerChat(NARRATOR, true);

  openChat('chat-2');
  const memories = loadCharacterMemories(NARRATOR);
  assert.deepEqual(ids(memories), ['mine-1']);
  assert.deepEqual(memories[0].supersedes, [], 'no pointer to a memory that stayed behind');
  assert.deepEqual(memories[0].entities, ['e-ship', 'e-mine']);

  openChat('chat-3');
  assert.deepEqual(loadCharacterMemories(NARRATOR), []);
  assert.deepEqual(loadCharacterEntityRegistry(NARRATOR), []);
});

test('per chat: what is learned is stored in the chat and nowhere else', () => {
  twoStories();
  const before = structuredClone(shared());
  setMemoriesPerChat(NARRATOR, true);
  const first = {};
  openChat('chat-3', first);

  saveCharacterMemories(NARRATOR, [memory('new-1', 'The lighthouse keeper is blind.', 'chat-3')]);
  saveRelationshipHistory(NARRATOR, { 'Keeper→User': { descriptors: [], updatedAt: 2 } });
  saveCanon(NARRATOR, 'A story about a lighthouse.');
  saveEpistemicKnowledge(NARRATOR, [{ id: 'k1', content: 'The keeper knows the tide table.' }]);
  savePersistentArcs(NARRATOR, [{ content: 'Never stored.', ts: 2, persistent: true }]);

  assert.deepEqual(ids(own().memories), ['new-1']);
  assert.equal(own().canon.text, 'A story about a lighthouse.');
  assert.equal(own().persistent_arcs, undefined, 'a pin has nowhere to be carried to');
  assert.deepEqual(shared(), before);

  openChat('chat-4');
  assert.deepEqual(loadCharacterMemories(NARRATOR), []);
  assert.deepEqual(loadEpistemicKnowledge(NARRATOR), []);

  openChat('chat-3', first);
  assert.deepEqual(ids(loadCharacterMemories(NARRATOR)), ['new-1']);
  assert.deepEqual(Object.keys(loadRelationshipHistory(NARRATOR)), ['Keeper→User']);
});

test('per chat: switching it off brings the shared memories back and keeps the chat its own', () => {
  twoStories();
  openChat('chat-1');
  setMemoriesPerChat(NARRATOR, true);
  saveCharacterMemories(NARRATOR, [
    ...loadCharacterMemories(NARRATOR),
    memory('ship-3', 'Odile cannot swim.', 'chat-1'),
  ]);

  setMemoriesPerChat(NARRATOR, false);

  assert.deepEqual(ids(loadCharacterMemories(NARRATOR)), ['ship-1', 'ship-2', 'mine-1', 'old']);
  assert.equal(loadPersistentArcs(NARRATOR).length, 1);
  assert.deepEqual(
    ids(own().memories),
    ['ship-1', 'ship-2', 'ship-3'],
    'kept for when it is on again',
  );

  setMemoriesPerChat(NARRATOR, true);
  assert.deepEqual(ids(loadCharacterMemories(NARRATOR)), ['ship-1', 'ship-2', 'ship-3']);
});

test('per chat: clearing empties this chat only, and the memories do not come back', () => {
  twoStories();
  const before = structuredClone(shared());
  openChat('chat-1');
  setMemoriesPerChat(NARRATOR, true);
  assert.equal(loadCharacterMemories(NARRATOR).length, 2);

  clearCharacterMemories(NARRATOR);

  assert.deepEqual(loadCharacterMemories(NARRATOR), []);
  assert.deepEqual(loadCharacterEntityRegistry(NARRATOR), []);
  assert.deepEqual(shared(), before);
});

test('per chat: the setting belongs to one character', () => {
  twoStories();
  saveCharacterMemories('Elara', [memory('e1', 'Elara is a smith.', 'chat-1')]);
  openChat('chat-2');

  setMemoriesPerChat(NARRATOR, true);

  assert.equal(keepsMemoriesPerChat('Elara'), false);
  assert.deepEqual(ids(loadCharacterMemories('Elara')), ['e1']);
  assert.deepEqual(ids(loadCharacterMemories(NARRATOR)), ['mine-1']);
});

test('per chat: a store copied from an older format is migrated where it is', () => {
  start();
  // A shared store from before memories had ids and graph fields.
  host.extension_settings[MODULE_NAME].characters[NARRATOR] = {
    schema_version: 1,
    memories: [{ type: 'fact', content: 'The well is dry.', ts: 1, source_chat_id: 'chat-1' }],
  };
  const before = structuredClone(shared());
  openChat('chat-1');
  setMemoriesPerChat(NARRATOR, true);

  assert.equal(ensureCharacterMigrated(NARRATOR), true);

  assert.ok(own().schema_version > 1);
  assert.equal(own().memories.length, 1);
  assert.ok(own().memories[0].id, 'the copy was brought to the current format');
  assert.deepEqual(shared(), before, 'the shared store waits until it is in use again');
});

test('store guard: a shared store follows the user, a chat store does not', () => {
  twoStories();
  openChat('chat-1');

  // Shared: a chat switch is no reason to drop what the model found.
  const sharedMoved = characterStoreGuard(NARRATOR);
  openChat('chat-2');
  assert.equal(sharedMoved(), false);

  // Flipping the switch changes the store under a running job.
  setMemoriesPerChat(NARRATOR, true);
  assert.equal(sharedMoved(), true);

  // Per chat: the store was that chat's. In the next chat it is another.
  const ownMoved = characterStoreGuard(NARRATOR);
  assert.equal(ownMoved(), false);
  openChat('chat-3');
  assert.equal(ownMoved(), true);
});
