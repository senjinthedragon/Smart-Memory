// Tests that run the real tier modules against a fake SillyTavern.
//
// Needs the stub loader: node --import ./tests/st-stub/register.mjs --test tests/
// (that is what `npm test` and `npm run test:unit` do). The loader redirects
// SillyTavern's modules to the fakes in tests/st-stub, where `host` holds the
// chat, the settings, the injected prompts and the model.

import test from 'node:test';
import assert from 'node:assert/strict';
import { host, resetHost, makeChat } from './st-stub/host.mjs';
import { scriptedModel, tasks } from './st-stub/model.mjs';
import {
  MODULE_NAME,
  META_KEY,
  EXTRACTION_MAX_CHARS,
  PROMPT_KEY_LONG,
  PROMPT_KEY_SESSION,
} from '../constants.js';
import { clearEmbeddingCache } from '../embeddings.js';
import { defaultSettings } from '../settings-defaults.js';
import {
  extractSessionMemories,
  consolidateSessionMemories,
  injectSessionMemories,
} from '../session.js';
import {
  extractAndStoreMemories,
  loadCharacterMemories,
  saveCharacterMemories,
  loadRelationshipHistory,
  consolidateMemories,
  injectMemories,
  deleteCharacterMemory,
} from '../longterm.js';
import { loadCharacterEntityRegistry } from '../graph-migration.js';
import { extractArcs } from '../arcs.js';
import { generateProfiles, loadProfiles } from '../profiles.js';
import { setPassTurnType } from '../memory-utils.js';
import { getMemoryCallLog } from '../generate.js';

// ---- Helpers ---------------------------------------------------------------

/**
 * Fresh host with default settings, embeddings off (word overlap is used
 * instead) and the local-hardware profile, plus any overrides.
 */
function setup(overrides = {}) {
  resetHost();
  host.extension_settings[MODULE_NAME] = {
    ...structuredClone(defaultSettings),
    enabled: true,
    source: 'main',
    hardware_profile: 'a',
    embedding_enabled: false,
    longterm_triggers_enabled: false,
    ...overrides,
  };
  host.chatMetadata[META_KEY] = {};
  return host.extension_settings[MODULE_NAME];
}

const SHORT_CHAT = [
  'I need a blade that is light and has good reach.',
  'Elara sets the hammer down. "For the Ashwood? You will want ash-proof steel."',
  'You know the Ashwood?',
  '"I grew up in Port Varen. I watched ships go in from that side. Few came back."',
  'Then you know why I need it by dawn.',
  '"Dawn. Come to the east door, not the front."',
];

// ---- Session extraction ----------------------------------------------------

test('session extraction stores what the model returns, with ids, and saves the chat', async () => {
  setup();
  host.chat = makeChat(SHORT_CHAT);
  const calls = scriptedModel({
    session:
      '[scene:2:session] The forge is dim, lit by a single flame.\n' +
      '[revelation:3:session] Elara grew up in Port Varen near the Ashwood.',
  });

  const added = await extractSessionMemories(host.chat);

  assert.equal(added, 2);
  assert.deepEqual(tasks(calls), ['session']);
  const stored = host.chatMetadata[META_KEY].sessionMemories;
  assert.equal(stored.length, 2);
  assert.ok(stored.every((m) => typeof m.id === 'string' && m.id.length > 0));
  assert.deepEqual(stored.map((m) => m.type).sort(), ['revelation', 'scene']);
  assert.ok(host.saves.metadata > 0);
});

test('session extraction skips the write when the abort check fires during the model call', async () => {
  setup();
  host.chat = makeChat(SHORT_CHAT);
  let switched = false;
  scriptedModel({
    session: () => {
      switched = true; // the chat is switched while the model is working
      return '[scene:2:session] The forge is dim.';
    },
  });

  await extractSessionMemories(host.chat, () => switched);

  assert.equal(host.chatMetadata[META_KEY].sessionMemories, undefined);
});

test('an edit made in the panel during session extraction survives the save', async () => {
  setup();
  host.chat = makeChat(SHORT_CHAT);
  host.chatMetadata[META_KEY].sessionMemories = [
    { id: 'keep', type: 'detail', content: 'The east door is used for night deliveries.' },
    { id: 'gone', type: 'detail', content: 'A cat sleeps on the anvil block.' },
  ];
  scriptedModel({
    session: () => {
      // While the model works, the user edits one memory and deletes another.
      const list = host.chatMetadata[META_KEY].sessionMemories;
      list.find((m) => m.id === 'keep').content = 'The east door is only opened at dawn.';
      host.chatMetadata[META_KEY].sessionMemories = list.filter((m) => m.id !== 'gone');
      return '[revelation:3:session] Elara grew up in Port Varen near the Ashwood.';
    },
  });

  await extractSessionMemories(host.chat);

  const stored = host.chatMetadata[META_KEY].sessionMemories;
  assert.equal(
    stored.find((m) => m.id === 'keep').content,
    'The east door is only opened at dawn.',
  );
  assert.equal(
    stored.find((m) => m.id === 'gone'),
    undefined,
  );
  assert.ok(stored.some((m) => m.content.includes('Port Varen')));
});

// ---- Long-term extraction --------------------------------------------------

const LONGTERM_ANSWER =
  '[fact:2:permanent] Elara grew up near Port Varen on the south coast.\n' +
  '[fact:2:permanent] Elara has a burn scar on her right forearm from a forge accident.\n' +
  '[relationship:3:permanent] We trade favours and she trusts me with the east door.';

test('long-term extraction asks for relationships only when Relationship History is on', async () => {
  setup({ relationships_enabled: false });
  host.chat = makeChat(SHORT_CHAT);
  let calls = scriptedModel({ longterm: LONGTERM_ANSWER });
  await extractAndStoreMemories('Elara', host.chat);
  assert.deepEqual(tasks(calls), ['longterm']);
  assert.equal(loadCharacterMemories('Elara').length, 3);
  assert.equal(Object.keys(loadRelationshipHistory('Elara')).length, 0);

  setup({ relationships_enabled: true });
  host.chat = makeChat(SHORT_CHAT);
  calls = scriptedModel({
    longterm: LONGTERM_ANSWER,
    relationships: 'Elara -> User: trusting(medium), guarded(low)',
  });
  await extractAndStoreMemories('Elara', host.chat);
  assert.deepEqual(tasks(calls), ['longterm', 'relationships']);
  assert.ok(Object.keys(loadRelationshipHistory('Elara')).length > 0);
});

test('a memory records the messages it was read from and the chat they were in', async () => {
  setup({ relationships_enabled: false });
  // Twelve messages. The pass reads four from the middle, the way Memorize
  // Chat works through a chat in chunks.
  host.chat = makeChat([...SHORT_CHAT, ...SHORT_CHAT]);
  const chunk = host.chat.slice(2, 6);
  scriptedModel({
    longterm: () => {
      host.chatId = 'chat-2'; // another chat is opened while the model works
      return LONGTERM_ANSWER;
    },
    session: '[revelation:3:session] Elara grew up in Port Varen near the Ashwood.',
  });

  await extractAndStoreMemories('Elara', chunk);

  const longterm = loadCharacterMemories('Elara');
  assert.equal(longterm.length, 3);
  for (const mem of longterm) {
    assert.deepEqual(mem.source_messages, [[2, 5]]);
    assert.equal(mem.source_chat_id, 'chat-1');
  }

  // Session memories take their range the same way. A group member's pass
  // reads a selection of messages: the range spans from the first to the last.
  host.chatId = 'chat-1';
  await extractSessionMemories([host.chat[1], host.chat[4], host.chat[7]]);
  const session = host.chatMetadata[META_KEY].sessionMemories;
  assert.deepEqual(session[0].source_messages, [[1, 7]]);
});

test('deleting a long-term memory takes it out of the prompt and out of its entity', async () => {
  setup({ relationships_enabled: false });
  host.chat = makeChat(SHORT_CHAT);
  scriptedModel({
    longterm:
      '[fact:2:permanent:entity=Elara/character] Elara grew up near Port Varen.\n' +
      '[fact:2:permanent:entity=Elara/character] Elara has a burn scar on her right forearm.',
  });
  await extractAndStoreMemories('Elara', host.chat);
  await injectMemories('Elara');
  assert.ok(host.prompts[PROMPT_KEY_LONG].value.includes('burn scar'));
  const scar = loadCharacterMemories('Elara').find((m) => m.content.includes('burn scar'));

  assert.equal(await deleteCharacterMemory('Elara', scar.id), true);

  assert.equal(loadCharacterMemories('Elara').length, 1);
  assert.ok(!host.prompts[PROMPT_KEY_LONG].value.includes('burn scar'));
  assert.ok(host.prompts[PROMPT_KEY_LONG].value.includes('Port Varen'));
  const elara = loadCharacterEntityRegistry('Elara').find((e) => e.name === 'Elara');
  assert.ok(!elara.memory_ids.includes(scar.id));
  // A second click on a row that is already gone does nothing.
  assert.equal(await deleteCharacterMemory('Elara', scar.id), false);
});

const TWO_FACTS =
  '[fact:2:permanent:entity=Elara/character] Elara grew up near Port Varen on the south coast.\n' +
  '[fact:2:permanent:entity=Elara/character] Elara has a burn scar on her right forearm.';

test('a pass that finds nothing new still updates relationships and confirms what it re-read', async () => {
  setup();
  host.chat = makeChat(SHORT_CHAT);
  let longtermAnswer = TWO_FACTS;
  const calls = scriptedModel({
    longterm: () => longtermAnswer,
    relationships: 'Elara -> User: trusting(medium)',
  });
  assert.equal(await extractAndStoreMemories('Elara', host.chat), 2);
  calls.length = 0;

  // Second pass: the model returns one fact that is already stored.
  longtermAnswer =
    '[fact:2:permanent:entity=Elara/character] Elara grew up near Port Varen on the south coast.';
  const added = await extractAndStoreMemories('Elara', host.chat);

  assert.equal(added, 0);
  assert.deepEqual(tasks(calls), ['longterm', 'relationships']);
  const [portVaren, scar] = loadCharacterMemories('Elara');
  assert.equal(portVaren.unconfirmed_since, 0, 're-extracted: confirmed');
  assert.equal(scar.unconfirmed_since, 2, 'not re-extracted in either pass');
});

test('an answer of NONE counts as a pass; a failed call changes nothing', async () => {
  setup();
  host.chat = makeChat(SHORT_CHAT);
  let longtermAnswer = TWO_FACTS;
  const calls = scriptedModel({
    longterm: () => longtermAnswer,
    relationships: 'Elara -> User: trusting(medium)',
  });
  await extractAndStoreMemories('Elara', host.chat);
  const before = loadCharacterMemories('Elara').map((m) => m.unconfirmed_since);

  // The model looked and found nothing worth storing.
  longtermAnswer = 'NONE';
  calls.length = 0;
  assert.equal(await extractAndStoreMemories('Elara', host.chat), 0);
  assert.deepEqual(tasks(calls), ['longterm', 'relationships']);
  const afterNone = loadCharacterMemories('Elara').map((m) => m.unconfirmed_since);
  assert.deepEqual(
    afterNone,
    before.map((n) => n + 1),
  );

  // The call failed or was aborted: nothing is asked or changed after it.
  longtermAnswer = '';
  calls.length = 0;
  assert.equal(await extractAndStoreMemories('Elara', host.chat), 0);
  assert.deepEqual(tasks(calls), ['longterm']);
  assert.deepEqual(
    loadCharacterMemories('Elara').map((m) => m.unconfirmed_since),
    afterNone,
  );

  // The model answered with something that is not a memory list.
  longtermAnswer = 'Elara smiles and hands over the blade.';
  calls.length = 0;
  assert.equal(await extractAndStoreMemories('Elara', host.chat), 0);
  assert.deepEqual(tasks(calls), ['longterm', 'relationships']);
  assert.deepEqual(
    loadCharacterMemories('Elara').map((m) => m.unconfirmed_since),
    afterNone,
    'an unreadable answer does not count against the stored memories',
  );
});

test('session extraction counts a pass that finds nothing new', async () => {
  setup();
  host.chat = makeChat(SHORT_CHAT);
  let answer =
    '[scene:2:session] The forge is dim, lit by a single flame.\n' +
    '[revelation:3:session] Elara grew up in Port Varen near the Ashwood.';
  scriptedModel({ session: () => answer });
  await extractSessionMemories(host.chat);
  const before = host.chatMetadata[META_KEY].sessionMemories.map((m) => m.unconfirmed_since);

  answer = 'NONE';
  assert.equal(await extractSessionMemories(host.chat), 0);

  assert.deepEqual(
    host.chatMetadata[META_KEY].sessionMemories.map((m) => m.unconfirmed_since),
    before.map((n) => n + 1),
  );
});

// ---- A stored memory comes back in other words ------------------------------

const STORED_FACT = '[fact:2:permanent] Elara grew up near Port Varen on the south coast.';
const REWORDED_FACT = '[fact:2:permanent] Elara grew up near Port Varen on the southern coast.';

/**
 * Stores STORED_FACT, then runs a second pass in which the model returns
 * REWORDED_FACT (nine of its ten words are the stored ones) and gives
 * `verdict` when asked what the new memory is to the stored one.
 */
async function rewordedFactPass(verdict) {
  setup({ relationships_enabled: false });
  host.chat = makeChat(SHORT_CHAT);
  let answer = STORED_FACT;
  const calls = scriptedModel({ longterm: () => answer, supersession: verdict });
  await extractAndStoreMemories('Elara', host.chat);
  calls.length = 0;
  answer = REWORDED_FACT;
  const added = await extractAndStoreMemories('Elara', host.chat);
  const stored = loadCharacterMemories('Elara');
  return {
    added,
    asked: tasks(calls),
    active: stored.filter((m) => !m.superseded_by),
    retired: stored.filter((m) => m.superseded_by),
  };
}

test('a stored fact that comes back in other words is not stored a second time', async () => {
  const { added, asked, active, retired } = await rewordedFactPass('SAME');

  assert.equal(added, 0);
  assert.deepEqual(asked, ['longterm', 'supersession']);
  assert.equal(active.length, 1);
  assert.equal(retired.length, 0);
  assert.match(active[0].content, /south coast/, 'the stored wording stays');
  assert.equal(active[0].unconfirmed_since, 0, 'and counts as confirmed');
});

test('a reworded fact is not stored twice when the model gives no usable verdict', async () => {
  for (const verdict of ['', 'Maybe.']) {
    const { added, active, retired } = await rewordedFactPass(verdict);

    assert.equal(added, 0, `verdict "${verdict}"`);
    assert.equal(active.length, 1);
    assert.equal(retired.length, 0);
    assert.equal(active[0].unconfirmed_since, 0);
  }
});

test('the verdicts UPDATE and INDEPENDENT are followed for a memory that reads like a stored one', async () => {
  const update = await rewordedFactPass('UPDATE');
  assert.equal(update.active.length, 1);
  assert.match(update.active[0].content, /southern coast/);
  assert.equal(update.retired.length, 1);
  assert.equal(update.retired[0].superseded_by, update.active[0].id);

  const independent = await rewordedFactPass('INDEPENDENT');
  assert.equal(independent.added, 1);
  assert.equal(independent.active.length, 2);
  assert.equal(independent.retired.length, 0);
});

test('the question about a similar memory offers SAME next to UPDATE and INDEPENDENT', async () => {
  setup({ relationships_enabled: false });
  host.chat = makeChat(SHORT_CHAT);
  let answer = STORED_FACT;
  const calls = scriptedModel({ longterm: () => answer, supersession: 'SAME' });
  await extractAndStoreMemories('Elara', host.chat);
  answer = REWORDED_FACT;
  await extractAndStoreMemories('Elara', host.chat);

  const question = calls.find((c) => c.task === 'supersession').prompt;
  assert.match(question, /Output exactly one word: SAME, UPDATE or INDEPENDENT$/);
  assert.ok(question.includes('south coast.') && question.includes('southern coast.'));
});

const RACK = '[detail:2:session] Elara keeps the commissioned blade on the rack by the east door.';

test('a session update that reads like the entry it replaces is stored and retires that entry', async () => {
  setup();
  host.chat = makeChat(SHORT_CHAT);
  let answer = RACK;
  const calls = scriptedModel({ session: () => answer });
  await extractSessionMemories(host.chat);
  // Ten of eleven words are the stored entry's. "now" marks it as a change.
  answer =
    '[detail:2:session] Elara now keeps the commissioned blade on the bench by the east door.';
  const added = await extractSessionMemories(host.chat);

  const stored = host.chatMetadata[META_KEY].sessionMemories;
  const active = stored.filter((m) => !m.superseded_by);
  const retired = stored.filter((m) => m.superseded_by);
  assert.equal(added, 1);
  assert.equal(active.length, 1);
  assert.match(active[0].content, /bench/);
  assert.equal(retired.length, 1);
  assert.match(retired[0].content, /rack/);
  assert.equal(retired[0].superseded_by, active[0].id);
  assert.deepEqual(active[0].supersedes, [retired[0].id]);
  assert.deepEqual(tasks(calls), ['session', 'session'], 'no model call is spent on it');
});

test('a session entry that comes back in other words confirms the stored entry', async () => {
  setup();
  host.chat = makeChat(SHORT_CHAT);
  let answer = RACK;
  scriptedModel({ session: () => answer });
  await extractSessionMemories(host.chat);
  answer = '[detail:2:session] Elara keeps the commissioned blade on a rack by the east door.';
  const added = await extractSessionMemories(host.chat);

  const stored = host.chatMetadata[META_KEY].sessionMemories;
  assert.equal(added, 0);
  assert.equal(stored.length, 1);
  assert.match(stored[0].content, /on the rack/);
  assert.equal(stored[0].unconfirmed_since, 0);
});

test('trigger keywords for the memories of one pass are asked for in a single call', async () => {
  setup({ relationships_enabled: false, longterm_triggers_enabled: true });
  host.chat = makeChat(SHORT_CHAT);
  const calls = scriptedModel({
    longterm: LONGTERM_ANSWER,
    triggers:
      '1: childhood, harbour, hometown\n2: injury, wound, heat\n3: loyalty, secret, bargain',
  });

  await extractAndStoreMemories('Elara', host.chat);

  assert.deepEqual(tasks(calls), ['longterm', 'triggers']);
  const stored = loadCharacterMemories('Elara');
  assert.equal(stored.length, 3);
  assert.ok(stored.every((m) => Array.isArray(m.triggers) && m.triggers.length > 0));
});

test('a memory that never gets trigger keywords stops being asked about', async () => {
  setup({ relationships_enabled: false, longterm_triggers_enabled: true });
  saveCharacterMemories('Elara', [
    { id: 'old', type: 'fact', content: 'Elara keeps bees behind the forge.', triggers: [] },
  ]);
  const answers = [
    '[fact:2:permanent] Elara grew up near Port Varen on the south coast.',
    '[fact:2:permanent] Elara has a burn scar on her right forearm.',
    '[fact:2:permanent] Elara sells blades to the harbour guard every spring.',
    '[fact:2:permanent] Elara refuses to work silver since her apprenticeship.',
  ];
  let pass = 0;
  // The model only ever returns keywords for the first line of a batch, so the
  // old memory (always listed after the new one) keeps coming back empty.
  const calls = scriptedModel({
    longterm: () => answers[pass++],
    triggers: (prompt) =>
      prompt.includes('numbered keyword lists') ? '1: alpha, beta, gamma' : '',
  });

  for (let i = 0; i < answers.length; i++) {
    host.chat = makeChat(SHORT_CHAT);
    await extractAndStoreMemories('Elara', host.chat);
  }

  const triggerCalls = calls.filter((c) => c.task === 'triggers');
  // Passes 1 and 2 include the old memory; after two empty results it is left out.
  assert.equal(triggerCalls.filter((c) => c.prompt.includes('keeps bees')).length, 2);
  const old = loadCharacterMemories('Elara').find((m) => m.id === 'old');
  assert.equal(old.trigger_attempts, 2);
});

test('extraction prompts stay within the excerpt budget however long the messages are', async () => {
  setup({ relationships_enabled: false });
  host.chat = makeChat(
    Array.from({ length: 40 }, (_, i) => `Message ${i}. ${'word '.repeat(700)}`),
  );
  const calls = scriptedModel({});

  await extractSessionMemories(host.chat);
  await extractAndStoreMemories('Elara', host.chat);
  await extractArcs(host.chat, 'Elara');

  assert.deepEqual(tasks(calls), ['session', 'longterm', 'arcs']);
  for (const call of calls) {
    // The excerpt is capped; the rest of the prompt is instructions.
    assert.ok(
      call.prompt.length < EXTRACTION_MAX_CHARS + 12000,
      `${call.task} prompt is ${call.prompt.length} characters`,
    );
    // The most recent message is what is kept.
    assert.ok(call.prompt.includes('Message 39.'));
    assert.ok(!call.prompt.includes('Message 0.'));
  }
});

// ---- Consolidation ---------------------------------------------------------

test('consolidation keeps retired memories and does not count them toward the limit', async () => {
  setup({ consolidation_enabled: true, longterm_max_memories: 3 });
  const retired = (n) => ({
    id: `r${n}`,
    type: 'fact',
    content: `Retired fact number ${n} about an old address.`,
    consolidated: true,
    superseded_by: 'a1',
  });
  saveCharacterMemories('Elara', [
    retired(1),
    retired(2),
    retired(3),
    { id: 'a1', type: 'fact', content: 'Elara lives above the forge.', consolidated: true },
    { id: 'a2', type: 'fact', content: 'Elara owns a grey cat.', consolidated: false },
    {
      id: 'a3',
      type: 'fact',
      content: 'Elara sells blades to the harbour guard.',
      consolidated: false,
    },
    { id: 'a4', type: 'event', content: 'We met at the spring fair.', consolidated: true },
  ]);
  scriptedModel({ 'longterm-consolidation': 'NONE' });

  await consolidateMemories('Elara', true);

  const stored = loadCharacterMemories('Elara');
  const active = stored.filter((m) => !m.superseded_by);
  assert.equal(stored.filter((m) => m.superseded_by).length, 3, 'retired memories are kept');
  assert.equal(active.length, 3, 'the limit applies to active memories only');
});

test('consolidation leaves each memory its own id, source messages, witnesses and use count', async () => {
  setup();
  host.chat = makeChat(SHORT_CHAT);
  const fact = (id, content, from) => ({
    id,
    type: 'fact',
    content,
    importance: 2,
    ts: 1000 + from,
    consolidated: false,
    source_messages: [[from, from + 2]],
    source_chat_id: 'chat-1',
    witnessed_by: ['Elara', 'Kael'],
    retrieval_count: 7,
    entities: [],
  });
  saveCharacterMemories('Elara', [
    fact('f-1', 'Elara has a burn scar on her right forearm.', 10),
    fact('f-2', 'Elara forges ash-proof steel.', 20),
    fact('f-3', 'Elara closes the forge at dusk.', 30),
    fact('f-4', 'Elara distrusts the harbour master.', 40),
  ]);
  // The model keeps all four as they are.
  scriptedModel({
    'longterm-consolidation':
      '[fact:2:permanent] Elara has a burn scar on her right forearm.\n' +
      '[fact:2:permanent] Elara forges ash-proof steel.\n' +
      '[fact:2:permanent] Elara closes the forge at dusk.\n' +
      '[fact:2:permanent] Elara distrusts the harbour master.',
  });

  await consolidateMemories('Elara', true);

  const stored = loadCharacterMemories('Elara');
  assert.deepEqual(stored.map((m) => m.id).sort(), ['f-1', 'f-2', 'f-3', 'f-4']);
  assert.deepEqual(
    stored.map((m) => m.source_messages[0][0]).sort(),
    [10, 20, 30, 40],
    'not the newest range four times',
  );
  assert.ok(stored.every((m) => m.witnessed_by?.join() === 'Elara,Kael'));
  assert.ok(stored.every((m) => m.retrieval_count === 7));
  assert.ok(stored.every((m) => m.consolidated === true));
});

test('session consolidation keeps the source messages of the entries', async () => {
  setup();
  host.chat = makeChat(SHORT_CHAT);
  const detail = (id, content, from) => ({
    id,
    type: 'detail',
    content,
    importance: 2,
    ts: 1000 + from,
    consolidated: false,
    source_messages: [[from, from + 2]],
  });
  host.chatMetadata[META_KEY].sessionMemories = [
    detail('d-1', 'The east door of the forge is unlocked.', 10),
    detail('d-2', 'A lantern hangs over the anvil.', 20),
    detail('d-3', 'The commissioned blade lies on the rack.', 30),
  ];
  scriptedModel({
    'session-consolidation':
      '[detail:2:session] The east door of the forge is unlocked.\n' +
      '[detail:2:session] A lantern hangs over the anvil.\n' +
      '[detail:2:session] The commissioned blade lies on the rack.',
  });

  await consolidateSessionMemories(true);

  const stored = host.chatMetadata[META_KEY].sessionMemories;
  assert.deepEqual(stored.map((m) => m.id).sort(), ['d-1', 'd-2', 'd-3']);
  assert.deepEqual(stored.map((m) => m.source_messages?.[0]?.[0]).sort(), [10, 20, 30]);
});

test('a chat switch while session consolidation saves does not write into the chat opened since', async () => {
  setup();
  host.chat = makeChat(SHORT_CHAT);
  const detail = (id, content) => ({
    id,
    type: 'detail',
    content,
    importance: 2,
    ts: 1000,
    consolidated: false,
  });
  host.chatMetadata[META_KEY].sessionMemories = [
    detail('d-1', 'The east door of the forge is unlocked.'),
    detail('d-2', 'A lantern hangs over the anvil.'),
    detail('d-3', 'The commissioned blade lies on the rack.'),
  ];
  host.chatMetadata[META_KEY].sessionEntities = [
    { id: 'e-1', name: 'forge', type: 'place', aliases: [], memory_ids: ['d-1'] },
  ];
  scriptedModel({
    'session-consolidation':
      '[detail:2:session] The east door of the forge is unlocked.\n' +
      '[detail:2:session] A lantern hangs over the anvil.\n' +
      '[detail:2:session] The commissioned blade lies on the rack.',
  });
  const otherChat = {
    [META_KEY]: { sessionMemories: [detail('x-1', 'A memory of the second chat.')] },
  };
  // The user opens another chat while the first of the two saves is on its way.
  let switched = false;
  host.onSaveMetadata = async () => {
    if (switched) return;
    switched = true;
    await new Promise((resolve) => setTimeout(resolve, 0));
    host.chatMetadata = structuredClone(otherChat);
  };

  await consolidateSessionMemories(true);
  host.onSaveMetadata = null;

  assert.ok(switched, 'the switch happened during a save');
  assert.deepEqual(
    host.chatMetadata[META_KEY].sessionMemories.map((m) => m.id),
    ['x-1'],
  );
});

test('session consolidation carries a panel edit made during the model call', async () => {
  setup({ consolidation_enabled: true });
  host.chatMetadata[META_KEY].sessionMemories = [
    {
      id: 's1',
      type: 'detail',
      content: 'The east door sticks in wet weather.',
      consolidated: false,
    },
    {
      id: 's2',
      type: 'detail',
      content: 'A brass bell hangs over the quench tank.',
      consolidated: false,
    },
    {
      id: 's3',
      type: 'detail',
      content: 'The bellows were patched with sailcloth.',
      consolidated: false,
    },
  ];
  scriptedModel({
    'session-consolidation': () => {
      host.chatMetadata[META_KEY].sessionMemories = host.chatMetadata[
        META_KEY
      ].sessionMemories.filter((m) => m.id !== 's2');
      return 'NONE';
    },
  });

  await consolidateSessionMemories(true);

  const ids = host.chatMetadata[META_KEY].sessionMemories.map((m) => m.id).sort();
  assert.deepEqual(ids, ['s1', 's3']);
});

// ---- Profiles --------------------------------------------------------------

const PROFILE_ANSWER =
  '<character_state>Elara is wary but warming to the user.</character_state>\n' +
  '<world_state>The Ashwood is dangerous after dark.</world_state>\n' +
  '<relationship_matrix>Elara -> User: cautious trust.</relationship_matrix>';

test('profiles are generated once and skipped while their inputs stay the same', async () => {
  setup();
  saveCharacterMemories('Elara', [
    { id: 'a1', type: 'fact', content: 'Elara lives above the forge.' },
  ]);
  const calls = scriptedModel({ profiles: PROFILE_ANSWER });

  const first = await generateProfiles('Elara');
  if (!first) {
    // The answer format above did not parse: fail with the reason, not a
    // confusing count mismatch further down.
    assert.fail('profile answer did not parse - update PROFILE_ANSWER to the current format');
  }
  const second = await generateProfiles('Elara');
  assert.equal(tasks(calls).length, 1, 'unchanged inputs: no second model call');
  assert.equal(second.generated_at, first.generated_at);

  await generateProfiles('Elara', null, true);
  assert.equal(tasks(calls).length, 2, 'force always asks the model');

  saveCharacterMemories('Elara', [
    { id: 'a1', type: 'fact', content: 'Elara lives above the forge.' },
    { id: 'a2', type: 'fact', content: 'Elara owns a grey cat.' },
  ]);
  await generateProfiles('Elara');
  assert.equal(tasks(calls).length, 3, 'a new memory changes the inputs');
  assert.ok(loadProfiles('Elara').input_key);
});

// ---- Injection -------------------------------------------------------------

test('the per-turn budget shift is applied at injection and never written to settings', async () => {
  const settings = setup({ longterm_inject_budget: 500 });
  saveCharacterMemories(
    'Elara',
    Array.from({ length: 12 }, (_, i) => ({
      id: `m${i}`,
      type: 'fact',
      content: `Fact ${i}: ${'detail '.repeat(30)}`,
      importance: 2,
    })),
  );
  const before = structuredClone(settings);

  setPassTurnType('action'); // long-term gets a smaller share in action turns
  try {
    await injectMemories('Elara');
  } finally {
    setPassTurnType(null);
  }
  const duringPass = host.prompts.smart_memory_long.value.length;
  await injectMemories('Elara');
  const outsidePass = host.prompts.smart_memory_long.value.length;

  assert.ok(duringPass > 0);
  assert.ok(duringPass < outsidePass, 'the shifted budget injects less long-term text');
  assert.deepEqual(settings, before, 'settings are untouched');
});

// ---- Call log --------------------------------------------------------------

test('an injection that waits for embeddings does not overwrite the prompt of a chat opened since', async () => {
  setup({
    embedding_enabled: true,
    embedding_source: 'ollama',
    embedding_url: 'http://localhost:11434',
    embedding_model: 'nomic-embed-text',
  });
  clearEmbeddingCache();
  // An embedding server that answers when the test lets it.
  let answer;
  const held = new Promise((release) => (answer = release));
  let asked;
  const firstRequest = new Promise((resolve) => (asked = resolve));
  globalThis.fetch = async (url, options) => {
    asked();
    await held;
    const inputs = JSON.parse(options.body).input;
    return { ok: true, json: async () => ({ embeddings: inputs.map(() => [0.1, 0.2, 0.3]) }) };
  };
  const memory = (id, type, content) => ({
    id,
    type,
    content,
    importance: 2,
    ts: 1000,
    consolidated: true,
  });
  host.chat = makeChat(['Tell me about the forge.', 'Elara smiles.']);
  host.chatMetadata = {
    [META_KEY]: { sessionMemories: [memory('s-1', 'detail', 'The forge is dim.')] },
  };
  saveCharacterMemories('Elara', [memory('e-1', 'fact', 'Elara grew up near Port Varen.')]);
  saveCharacterMemories('Kael', [memory('k-1', 'fact', 'Kael is a harbour pilot.')]);

  // The injection after a pass: it scores the memories against the last turn
  // and waits for the embedding of that turn.
  const afterPass = Promise.all([injectMemories('Elara', true), injectSessionMemories(true)]);
  await firstRequest;

  // Meanwhile the user opens Kael's chat, and its injections are restored.
  host.name2 = 'Kael';
  host.chatId = 'chat-2';
  host.chat = makeChat(['Hello Kael.', 'Kael nods.'], { char: 'Kael' });
  host.chatMetadata = {
    [META_KEY]: { sessionMemories: [memory('s-2', 'detail', 'The pier is wet.')] },
  };
  await injectMemories('Kael');
  await injectSessionMemories();

  answer();
  await afterPass;
  delete globalThis.fetch;

  assert.match(host.prompts[PROMPT_KEY_LONG].value, /Kael is a harbour pilot/);
  assert.doesNotMatch(host.prompts[PROMPT_KEY_LONG].value, /Port Varen/);
  assert.match(host.prompts[PROMPT_KEY_SESSION].value, /The pier is wet/);
  assert.doesNotMatch(host.prompts[PROMPT_KEY_SESSION].value, /forge/);
});

test('every model call is recorded with its task label', async () => {
  setup({ relationships_enabled: false });
  host.chat = makeChat(SHORT_CHAT);
  scriptedModel({ session: '[scene:2:session] The forge is dim.' });
  const before = getMemoryCallLog().length;

  await extractSessionMemories(host.chat);

  const log = getMemoryCallLog();
  assert.ok(log.length > before || log.length === 50);
  assert.equal(log.at(-1).task, 'session');
  assert.equal(typeof log.at(-1).ms, 'number');
});

// ---- What is injected ---------------------------------------------------------

/** A stored long-term memory, complete enough for the injector. */
const stored = (id, type, content) => ({
  id,
  type,
  content,
  ts: 1,
  importance: 2,
  expiration: 'permanent',
});

test('long-term injection uses the room its budget gives, also for many memories of one type', async () => {
  // Eight short facts are far below 500 tokens. The per-type cap of three
  // used to be applied after the budget trim and left five of them out.
  setup();
  saveCharacterMemories(
    'Elara',
    Array.from({ length: 8 }, (_, i) =>
      stored(`f${i}`, 'fact', `Fact number ${i} about the forge.`),
    ),
  );

  await injectMemories('Elara');

  const prompt = host.prompts[PROMPT_KEY_LONG].value;
  for (let i = 0; i < 8; i++)
    assert.ok(prompt.includes(`Fact number ${i} `), `fact ${i} is injected`);
});

test('long-term injection on a tight budget keeps a few of every type before more of one', async () => {
  // Room for about six entries: twelve preferences must not push the one
  // fact, relationship and event out.
  setup({ longterm_inject_budget: 60 });
  saveCharacterMemories('Elara', [
    ...Array.from({ length: 12 }, (_, i) =>
      stored(`p${i}`, 'preference', `Likes slow scenes, variant number ${i}.`),
    ),
    stored('f', 'fact', 'Elara owns the forge by the harbour.'),
    stored('r', 'relationship', 'Elara trusts the user with the ledger.'),
    stored('e', 'event', 'The guild fined Elara forty silver.'),
  ]);

  await injectMemories('Elara');

  const prompt = host.prompts[PROMPT_KEY_LONG].value;
  assert.ok(prompt.includes('owns the forge'));
  assert.ok(prompt.includes('trusts the user'));
  assert.ok(prompt.includes('fined Elara'));
  const preferences = (prompt.match(/variant number/g) ?? []).length;
  assert.ok(preferences >= 2 && preferences < 12, `some preferences, not all (${preferences})`);
});
