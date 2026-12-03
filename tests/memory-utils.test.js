import test from 'node:test';
import assert from 'node:assert/strict';
import {
  adaptiveBudgets,
  buildCurrentSceneStateBlock,
  carryOverUserEdits,
  getInjectBudget,
  classifyTurn,
  hybridScore,
  memoryUtilityScore,
  planTriggerBatches,
  prioritizeMemories,
  reconcileTypeEntries,
  selectProtectedMemories,
  selectWithinBudget,
  removeMemoryAt,
  setPassTurnType,
  sourceRange,
  snapshotForUserEdits,
  sortByTimeline,
  trimByPriority,
  keywordSet,
  deriveTriggers,
} from '../memory-utils.js';
import { splitWords } from '../similarity.js';

test('trimByPriority keeps high-importance memories over low-importance ones', () => {
  const memories = [
    { type: 'fact', content: 'low old', importance: 1, ts: 1000 },
    { type: 'fact', content: 'high old', importance: 3, ts: 900 },
    { type: 'fact', content: 'medium new', importance: 2, ts: 3000 },
  ];

  const trimmed = trimByPriority(memories, 2);
  const contents = trimmed.map((m) => m.content);

  assert.equal(trimmed.length, 2);
  assert.ok(contents.includes('high old'));
  assert.ok(contents.includes('medium new'));
  assert.ok(!contents.includes('low old'));
});

test('trimByPriority favors permanent expiration over scene when importance ties', () => {
  const memories = [
    {
      type: 'event',
      content: 'temporary tavern chatter',
      importance: 2,
      expiration: 'scene',
      ts: 5000,
    },
    {
      type: 'event',
      content: 'major oath was sworn',
      importance: 2,
      expiration: 'permanent',
      ts: 1000,
    },
  ];

  const trimmed = trimByPriority(memories, 1);
  assert.equal(trimmed[0].content, 'major oath was sworn');
});

test('prioritizeMemories boosts recurring keywords compared to one-off details', () => {
  const prioritized = prioritizeMemories([
    {
      type: 'fact',
      content: 'The relic is hidden in the crypt vault',
      importance: 2,
      expiration: 'session',
      ts: 1000,
    },
    {
      type: 'event',
      content: 'They opened the crypt gate at midnight',
      importance: 2,
      expiration: 'session',
      ts: 900,
    },
    {
      type: 'detail',
      content: 'A lantern flickered once near the doorway',
      importance: 2,
      expiration: 'scene',
      ts: 3000,
    },
  ]);

  assert.equal(prioritized[0].content, 'The relic is hidden in the crypt vault');
  assert.equal(prioritized[1].content, 'They opened the crypt gate at midnight');
});

test('reconcileTypeEntries replaces overlapping base entry with promoted update', async () => {
  const base = [{ type: 'relationship', content: 'We are married.', ts: 1234 }];
  const promoted = [{ type: 'relationship', content: 'We are married. Happily.', ts: 9999 }];

  const reconciled = await reconcileTypeEntries(base, promoted, 0.65);

  assert.equal(reconciled.length, 1);
  assert.equal(reconciled[0].content, promoted[0].content);
  assert.equal(reconciled[0].ts, 1234);
});

test('reconcileTypeEntries appends genuinely new entries', async () => {
  const base = [{ type: 'fact', content: 'The ring is silver.' }];
  const promoted = [{ type: 'fact', content: 'The house has a red door.' }];

  const reconciled = await reconcileTypeEntries(base, promoted, 0.7);

  assert.equal(reconciled.length, 2);
  assert.ok(reconciled.some((m) => m.content === 'The ring is silver.'));
  assert.ok(reconciled.some((m) => m.content === 'The house has a red door.'));
});

test('reconcileTypeEntries infers timestamp for new promoted entries from timeline pool', async () => {
  const base = [{ type: 'event', content: 'We escaped the city.', ts: 2000 }];
  const unprocessed = [{ type: 'event', content: 'We escaped the city at dawn.', ts: 3000 }];
  const promoted = [
    { type: 'event', content: 'We escaped the city at dawn via the east gate.', ts: 9999 },
  ];

  const reconciled = await reconcileTypeEntries(base, promoted, 0.7, [...base, ...unprocessed]);
  const added = reconciled.find((m) => m.content === promoted[0].content);

  assert.ok(added);
  assert.equal(added.ts, 3000);
});

// A stored memory the way the tiers keep it, and a parsed consolidation line.
const storedMemory = (id, content, extra = {}) => ({
  id,
  type: 'fact',
  content,
  importance: 2,
  expiration: 'permanent',
  ts: 1000,
  consolidated: false,
  source_messages: [[4, 9]],
  source_chat_id: 'chat-1',
  witnessed_by: ['Elara', 'Kael'],
  retrieval_count: 7,
  confidence: 0.8,
  triggers: ['forge'],
  entities: ['ent-1'],
  supersedes: [],
  ...extra,
});
const consolidationLine = (content, extra = {}) => ({
  id: 'line-' + content.length,
  type: 'fact',
  content,
  importance: 3,
  expiration: 'permanent',
  ts: 9999,
  consolidated: true,
  source_messages: [],
  entities: [],
  supersedes: [],
  superseded_by: null,
  ...extra,
});

test('a batch entry the model returns stays the same memory: id, source, witnesses, use count', async () => {
  const base = [storedMemory('base-1', 'The ring is silver.', { consolidated: true })];
  const batch = [
    storedMemory('new-1', 'Elara has a burn scar on her right forearm.', {
      source_messages: [[10, 12]],
    }),
    storedMemory('new-2', 'Elara closes the forge at dusk.', { source_messages: [[30, 32]] }),
  ];
  const lines = [
    consolidationLine('Elara has a burn scar on her right forearm.'),
    consolidationLine('Elara closes the forge at dusk.'),
  ];

  const result = await reconcileTypeEntries(base, lines, 0.7, [...base, ...batch]);

  assert.deepEqual(
    result.map((m) => m.id),
    ['base-1', 'new-1', 'new-2'],
  );
  const scar = result[1];
  assert.deepEqual(scar.source_messages, [[10, 12]]);
  assert.deepEqual(result[2].source_messages, [[30, 32]]);
  assert.deepEqual(scar.witnessed_by, ['Elara', 'Kael']);
  assert.equal(scar.retrieval_count, 7);
  assert.equal(scar.confidence, 0.8);
  assert.deepEqual(scar.triggers, ['forge']);
  assert.deepEqual(scar.entities, ['ent-1']);
  assert.equal(scar.ts, 1000);
  assert.equal(scar.consolidated, true, 'what the line says is taken from the line');
  assert.equal(scar.importance, 3);
});

test('a base entry the model rewords keeps its id and its link to what it replaced', async () => {
  const base = [
    storedMemory('base-1', 'We are married.', { consolidated: true, supersedes: ['old-1'] }),
  ];
  const lines = [consolidationLine('We are married. Happily.')];

  const [result] = await reconcileTypeEntries(base, lines, 0.65, base);

  assert.equal(result.id, 'base-1');
  assert.equal(result.content, 'We are married. Happily.');
  assert.deepEqual(result.supersedes, ['old-1']);
  assert.deepEqual(result.source_messages, [[4, 9]]);
});

test('two lines never become the same memory', async () => {
  const batch = [storedMemory('new-1', 'Elara closes the forge at dusk.')];
  const lines = [
    consolidationLine('Elara closes the forge at dusk.', { id: 'line-a' }),
    consolidationLine('Kael opens the forge at dawn.', { id: 'line-b' }),
  ];

  const result = await reconcileTypeEntries([], lines, 0.7, batch);

  assert.deepEqual(
    result.map((m) => m.id),
    ['new-1', 'line-b'],
  );
});

test('a line written from several entries is a new memory with the source of the one it most resembles', async () => {
  const batch = [
    storedMemory('new-1', 'Elara closes the forge at dusk.', { source_messages: [[30, 32]] }),
    storedMemory('new-2', 'The harbour master is feared in Port Varen.', {
      source_messages: [[50, 52]],
      witnessed_by: ['Kael'],
    }),
  ];
  const lines = [
    consolidationLine("Elara closes the forge at dusk and counts the day's coin with Kael."),
  ];

  const [result] = await reconcileTypeEntries([], lines, 0.7, batch);

  assert.equal(result.id, lines[0].id, 'a new memory');
  assert.deepEqual(result.source_messages, [[30, 32]]);
  assert.equal(result.source_chat_id, 'chat-1');
  assert.deepEqual(result.witnessed_by, ['Elara', 'Kael']);
  assert.equal(result.retrieval_count, undefined, 'its use count starts over');
});

test('sortByTimeline returns memories in chronological order', () => {
  const sorted = sortByTimeline([
    { content: 'late', ts: 300 },
    { content: 'early', ts: 100 },
    { content: 'middle', ts: 200 },
  ]);

  assert.deepEqual(
    sorted.map((m) => m.content),
    ['early', 'middle', 'late'],
  );
});

test('memoryUtilityScore boosts persona and intimacy relevant memories', () => {
  const base = {
    type: 'preference',
    content: 'The user prefers slow-burn affectionate scenes.',
    importance: 2,
    expiration: 'permanent',
    ts: 1000,
  };
  const low = memoryUtilityScore({
    ...base,
    persona_relevance: 0,
    intimacy_relevance: 0,
    retrieval_count: 0,
  });
  const high = memoryUtilityScore({
    ...base,
    persona_relevance: 3,
    intimacy_relevance: 3,
    retrieval_count: 4,
  });
  assert.ok(high > low);
});

test('selectProtectedMemories keeps one memory per required type', () => {
  const memories = [
    { type: 'relationship', content: 'We trust each other deeply.', importance: 3, ts: 1000 },
    { type: 'relationship', content: 'We had a minor disagreement.', importance: 1, ts: 1500 },
    { type: 'preference', content: 'She likes teasing banter.', importance: 2, ts: 1200 },
    { type: 'fact', content: 'She always wears silver rings.', importance: 2, ts: 900 },
  ];
  const selected = selectProtectedMemories(memories, ['relationship', 'preference', 'fact']);
  assert.equal(selected.length, 3);
  assert.ok(selected.some((m) => m.type === 'relationship' && m.content.includes('trust')));
  assert.ok(selected.some((m) => m.type === 'preference'));
  assert.ok(selected.some((m) => m.type === 'fact'));
});

test('buildCurrentSceneStateBlock keeps newest scene-oriented memories', () => {
  const block = buildCurrentSceneStateBlock([
    { type: 'scene', content: 'Old tavern room.', ts: 10 },
    { type: 'scene', content: 'Rainy balcony at midnight.', ts: 20 },
    { type: 'development', content: 'Trust deepened after the apology.', ts: 30 },
    { type: 'detail', content: 'Her coat is still wet from the storm.', ts: 25 },
    { type: 'revelation', content: 'She admits the letter was forged.', ts: 35 },
  ]);

  assert.match(block, /Rainy balcony at midnight\./);
  assert.match(block, /Trust deepened after the apology\./);
  assert.match(block, /coat is still wet/);
  assert.match(block, /letter was forged/);
  assert.doesNotMatch(block, /Old tavern room/);
});

test('hybridScore boosts memories with entity overlap and arc relevance', () => {
  const focused = {
    type: 'event',
    content: 'Alex reveals the hidden key at the old tower.',
    importance: 2,
    expiration: 'session',
    ts: 1000,
    entities: ['e1'],
    time_scope: 'session',
    contradicts: [],
  };
  const unfocused = {
    type: 'event',
    content: 'The weather stayed calm through the afternoon.',
    importance: 2,
    expiration: 'session',
    ts: 1000,
    entities: ['e2'],
    time_scope: 'global',
    contradicts: [],
  };

  const context = {
    turnMentions: new Set(['alex', 'tower']),
    entityRegistry: [
      { id: 'e1', name: 'Alex', aliases: [] },
      { id: 'e2', name: 'Harbor', aliases: [] },
    ],
    arcs: [{ content: 'Find the hidden key in the old tower.' }],
  };

  assert.ok(hybridScore(focused, context) > hybridScore(unfocused, context));
});

test('hybridScore applies w5 turn similarity boost when turnSimilarities provided', () => {
  const base = {
    type: 'fact',
    content: 'The key is hidden in the tower.',
    importance: 2,
    expiration: 'permanent',
    ts: 1000,
    entities: [],
    time_scope: 'global',
    contradicts: [],
  };
  const highTurnSim = { ...base, id: 'mem-relevant' };
  const lowTurnSim = { ...base, id: 'mem-irrelevant' };

  const context = {
    turnSimilarities: new Map([
      ['mem-relevant', 0.9],
      ['mem-irrelevant', 0.05],
    ]),
    w5: 0.6,
  };

  assert.ok(hybridScore(highTurnSim, context) > hybridScore(lowTurnSim, context));
  // w5 = 0 should produce equal scores (both use the same base fields)
  assert.equal(
    hybridScore(highTurnSim, { ...context, w5: 0 }),
    hybridScore(lowTurnSim, { ...context, w5: 0 }),
  );
});

test('hybridScore penalizes unresolved contradictions', () => {
  const clean = {
    type: 'fact',
    content: 'She lives in Berlin now.',
    importance: 3,
    expiration: 'permanent',
    ts: 1000,
    entities: [],
    time_scope: 'global',
    contradicts: [],
  };
  const contradicted = {
    ...clean,
    contradicts: ['m-older'],
  };
  assert.ok(hybridScore(clean, {}) > hybridScore(contradicted, {}));
});

test('classifyTurn detects intimate, transition, action, then dialogue fallback', () => {
  assert.equal(classifyTurn('He leans in to kiss her and gently caresses her cheek.'), 'intimate');
  assert.equal(classifyTurn('Hours later, they returned to the cabin before dawn.'), 'transition');
  assert.equal(classifyTurn('She dodged, then lunged forward to attack again.'), 'action');
  assert.equal(classifyTurn('They talk quietly about their plans for tomorrow.'), 'dialogue');
});

test('adaptiveBudgets preserves total budget while reallocating by turn type', () => {
  const settings = {
    longterm_inject_budget: 500,
    session_inject_budget: 400,
    scene_inject_budget: 300,
    arcs_inject_budget: 400,
    profiles_inject_budget: 200,
  };
  const baseTotal = 1800;

  const action = adaptiveBudgets(settings, 'action');
  const actionTotal = Object.values(action).reduce((sum, v) => sum + v, 0);

  assert.equal(actionTotal, baseTotal);
  assert.ok(action.session > settings.session_inject_budget);
  assert.ok(action.longterm < settings.longterm_inject_budget);
});

// ---- carryOverUserEdits ----------------------------------------------------

const mem = (id, content, type = 'fact') => ({ id, type, content });

test('carryOverUserEdits returns the result untouched when nothing changed', () => {
  const loaded = [mem('a', 'one'), mem('b', 'two')];
  const before = snapshotForUserEdits(loaded);
  const result = [mem('a', 'one'), mem('b', 'two'), mem('c', 'new from the pass')];
  assert.equal(carryOverUserEdits(before, loaded, result), result);
});

test('carryOverUserEdits removes a memory the user deleted during the pass', () => {
  const before = snapshotForUserEdits([mem('a', 'one'), mem('b', 'two')]);
  const current = [mem('a', 'one')];
  const result = [mem('a', 'one'), mem('b', 'two'), mem('c', 'three')];
  assert.deepEqual(
    carryOverUserEdits(before, current, result).map((m) => m.id),
    ['a', 'c'],
  );
});

test('carryOverUserEdits keeps text the user edited during the pass', () => {
  const before = snapshotForUserEdits([mem('a', 'one'), mem('b', 'two')]);
  const current = [mem('a', 'one, corrected'), mem('b', 'two')];
  const result = [{ ...mem('a', 'one'), confidence: 0.9 }, mem('b', 'two')];
  const out = carryOverUserEdits(before, current, result);
  assert.equal(out[0].content, 'one, corrected');
  // Fields the pass computed are kept.
  assert.equal(out[0].confidence, 0.9);
});

test('carryOverUserEdits appends a memory the user added during the pass', () => {
  const before = snapshotForUserEdits([mem('a', 'one')]);
  const current = [mem('a', 'one'), mem('u', 'added by hand')];
  const result = [mem('a', 'one'), mem('c', 'new from the pass')];
  assert.deepEqual(
    carryOverUserEdits(before, current, result).map((m) => m.id),
    ['a', 'c', 'u'],
  );
});

test('carryOverUserEdits ignores entries whose id is not stable', () => {
  // The same stored entry loaded twice without a stored id gets two random ids.
  const before = snapshotForUserEdits([mem('rand1', 'no stored id')]);
  const current = [mem('rand2', 'no stored id')];
  const result = [mem('rand1', 'no stored id'), mem('c', 'new from the pass')];
  assert.deepEqual(
    carryOverUserEdits(before, current, result).map((m) => m.id),
    ['rand1', 'c'],
  );
});

test('carryOverUserEdits leaves a merged replacement alone', () => {
  // The pass merged a and b into z. The user edited a meanwhile: there is no
  // entry left to carry the edit into, and nothing is duplicated.
  const before = snapshotForUserEdits([mem('a', 'one'), mem('b', 'two')]);
  const current = [mem('a', 'one, corrected'), mem('b', 'two')];
  const result = [mem('z', 'one and two')];
  assert.deepEqual(carryOverUserEdits(before, current, result), [mem('z', 'one and two')]);
});

// ---- planTriggerBatches ----------------------------------------------------

const bare = (n) => Array.from({ length: n }, (_, i) => ({ content: `m${i}`, triggers: [] }));

test('planTriggerBatches puts new memories in one batch and fills it from the backlog', () => {
  const fresh = bare(3);
  const backlog = bare(20);
  const batches = planTriggerBatches(fresh, backlog, 10, 2);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 10);
  assert.deepEqual(batches[0].slice(0, 3), fresh);
});

test('planTriggerBatches works a backlog off one batch per pass', () => {
  const batches = planTriggerBatches([], bare(25), 10, 2);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 10);
});

test('planTriggerBatches handles every new memory even past one batch', () => {
  const batches = planTriggerBatches(bare(13), bare(20), 10, 2);
  assert.deepEqual(
    batches.map((b) => b.length),
    [10, 10],
  );
  // A full batch of new memories leaves no room for the backlog.
  assert.deepEqual(
    planTriggerBatches(bare(10), bare(5), 10, 2).map((b) => b.length),
    [10],
  );
});

test('planTriggerBatches leaves out memories with triggers or too many attempts', () => {
  const fresh = [
    { content: 'has', triggers: ['x'] },
    { content: 'needs', triggers: [] },
  ];
  const backlog = [
    { content: 'gave up', triggers: [], trigger_attempts: 2 },
    { content: 'one try', triggers: [], trigger_attempts: 1 },
    { content: 'never had the field' },
  ];
  const batches = planTriggerBatches(fresh, backlog, 10, 2);
  assert.deepEqual(
    batches[0].map((m) => m.content),
    ['needs', 'one try', 'never had the field'],
  );
  assert.deepEqual(planTriggerBatches([], [], 10, 2), []);
});

// ---- getInjectBudget -------------------------------------------------------

test('getInjectBudget returns the configured budget outside a pass', () => {
  setPassTurnType(null);
  const settings = { longterm_inject_budget: 450, arcs_inject_budget: 700 };
  assert.equal(getInjectBudget('longterm', settings), 450);
  assert.equal(getInjectBudget('arcs', settings), 700);
  // Unset tiers fall back to their defaults.
  assert.equal(getInjectBudget('session', settings), 400);
  assert.equal(getInjectBudget('scenes', settings), 300);
  assert.equal(getInjectBudget('profiles', settings), 200);
});

test('getInjectBudget shifts by turn type during a pass and leaves settings alone', () => {
  const settings = {
    longterm_inject_budget: 500,
    session_inject_budget: 400,
    scene_inject_budget: 300,
    arcs_inject_budget: 400,
    profiles_inject_budget: 200,
  };
  const before = { ...settings };
  setPassTurnType('action');
  try {
    const shifted = adaptiveBudgets(settings, 'action');
    assert.equal(getInjectBudget('session', settings), shifted.session);
    assert.equal(getInjectBudget('longterm', settings), shifted.longterm);
    assert.notEqual(getInjectBudget('session', settings), settings.session_inject_budget);
    // A budget changed during the pass (a slider, auto-tune) is picked up at once.
    settings.session_inject_budget = 800;
    assert.equal(getInjectBudget('session', settings), adaptiveBudgets(settings, 'action').session);
    settings.session_inject_budget = 400;
  } finally {
    setPassTurnType(null);
  }
  assert.deepEqual(settings, before);
  assert.equal(getInjectBudget('session', settings), 400);
});

test('sourceRange reports where the messages sit, wherever in the chat that is', () => {
  const chat = Array.from({ length: 12 }, (_, i) => ({ mes: `message ${i}` }));

  // The tail of the chat, a chunk from the middle, and a filtered selection.
  assert.deepEqual(sourceRange(chat, chat.slice(8)), [8, 11]);
  assert.deepEqual(sourceRange(chat, chat.slice(3, 7)), [3, 6]);
  assert.deepEqual(sourceRange(chat, [chat[2], chat[5], chat[9]]), [2, 9]);
});

test('sourceRange returns null for messages that are not in the chat', () => {
  const chat = [{ mes: 'one' }, { mes: 'two' }];

  // Copies are not the chat's own objects, and neither are another chat's messages.
  assert.equal(sourceRange(chat, [{ mes: 'one' }]), null);
  assert.equal(sourceRange(chat, []), null);
  assert.equal(sourceRange(undefined, [chat[0]]), null);
});

test('removeMemoryAt brings back the memory that the deleted one had replaced', () => {
  const memories = [
    { id: 'old', content: 'Elara works at the forge.', superseded_by: 'new', valid_to: 12 },
    { id: 'new', content: 'Elara left the forge.', supersedes: ['old'] },
    { id: 'other', content: 'Port Varen lies south.', contradicts: ['new'], supersedes: ['new'] },
  ];
  const registry = [{ id: 'e1', name: 'Elara', memory_ids: ['old', 'new'] }];

  const removed = removeMemoryAt(memories, 1, registry);

  assert.equal(removed.id, 'new');
  assert.deepEqual(
    memories.map((m) => m.id),
    ['old', 'other'],
  );
  // The older fact is current again instead of pointing at nothing.
  assert.equal(memories[0].superseded_by, null);
  assert.equal(memories[0].valid_to, null);
  assert.deepEqual(memories[1].contradicts, []);
  assert.deepEqual(memories[1].supersedes, []);
  assert.deepEqual(registry[0].memory_ids, ['old']);
});

test('removeMemoryAt leaves everything alone for a position that does not exist', () => {
  const memories = [{ id: 'a', content: 'One.' }];

  assert.equal(removeMemoryAt(memories, 5), null);
  assert.equal(removeMemoryAt(memories, -1), null);
  assert.equal(removeMemoryAt(memories, NaN), null);
  assert.equal(memories.length, 1);
});

test('removeMemoryAt removes a memory that has no id, by position', () => {
  const memories = [{ content: 'Old entry without an id.' }, { id: 'b', content: 'Two.' }];

  const removed = removeMemoryAt(memories, 0);

  assert.equal(removed.content, 'Old entry without an id.');
  assert.deepEqual(
    memories.map((m) => m.id),
    ['b'],
  );
});

test('splitWords keeps words of every script and gives the same result for English', () => {
  assert.deepEqual(splitWords("Elara's forge, near Port-Varen (2 days)."), [
    'elara',
    's',
    'forge',
    'near',
    'port',
    'varen',
    '2',
    'days',
  ]);
  assert.deepEqual(splitWords('Café Élan, naïve'), ['café', 'élan', 'naïve']);
  assert.deepEqual(splitWords('Элара доверяет Финну.'), ['элара', 'доверяет', 'финну']);
  assert.deepEqual(splitWords('Η Ελάρα εμπιστεύεται'), ['η', 'ελάρα', 'εμπιστεύεται']);
  assert.deepEqual(splitWords(''), []);
  assert.deepEqual(splitWords(null), []);
});

test('keywords and trigger candidates exist for text that is not English', () => {
  // With an a-z-only pattern these were empty sets: no keyword relevance and
  // no trigger words for a roleplay in Russian.
  assert.deepEqual([...keywordSet('Элара выросла возле порта Варен.')].sort(), [
    'варен',
    'возле',
    'выросла',
    'порта',
    'элара',
  ]);
  assert.deepEqual(deriveTriggers('Элара выросла возле порта Варен.', ['Элара']).sort(), [
    'варен',
    'возле',
    'выросла',
    'порта',
  ]);
  // An accented word stays one word.
  assert.ok(keywordSet('She owns the café near the harbour.').has('café'));
});

// ---- What fits the budget ------------------------------------------------------

/** One entry costs one token, so a budget is a number of entries. */
const perEntry = (list) => list.length;
const entry = (type, name) => ({ type, content: name });
const names = (list) => list.map((m) => m.content);

test('selectWithinBudget: everything that fits is kept, in ranked order', () => {
  const ranked = [entry('fact', 'f1'), entry('event', 'e1'), entry('fact', 'f2')];
  const chosen = selectWithinBudget(ranked, { budget: 5, perTypeCap: 2, cost: perEntry });
  assert.deepEqual(names(chosen), ['f1', 'e1', 'f2']);
});

test('selectWithinBudget: a few of every type come before more of one type', () => {
  const ranked = [
    entry('preference', 'p1'),
    entry('preference', 'p2'),
    entry('preference', 'p3'),
    entry('preference', 'p4'),
    entry('fact', 'f1'),
    entry('relationship', 'r1'),
    entry('event', 'e1'),
  ];
  const chosen = selectWithinBudget(ranked, { budget: 5, perTypeCap: 2, cost: perEntry });
  assert.deepEqual(names(chosen), ['p1', 'p2', 'f1', 'r1', 'e1']);
});

test('selectWithinBudget: room that is left is filled, whatever the type', () => {
  // Applied after the budget trim, the cap left this list at two entries
  // with room for five.
  const ranked = ['f1', 'f2', 'f3', 'f4', 'f5', 'f6'].map((name) => entry('fact', name));
  const chosen = selectWithinBudget(ranked, { budget: 5, perTypeCap: 2, cost: perEntry });
  assert.deepEqual(names(chosen), ['f1', 'f2', 'f3', 'f4', 'f5']);
});

test('selectWithinBudget: an entry that is too long is passed over for a shorter one', () => {
  const ranked = [entry('fact', 'short'), entry('fact', 'x'.repeat(40)), entry('event', 'tiny')];
  const byLength = (list) => list.reduce((sum, m) => sum + m.content.length, 0);
  const chosen = selectWithinBudget(ranked, { budget: 12, perTypeCap: 2, cost: byLength });
  assert.deepEqual(names(chosen), ['short', 'tiny']);
});

test('selectWithinBudget: protected entries stay, and a budget too small still gets the best entry', () => {
  const ranked = [entry('fact', 'f1'), entry('fact', 'f2'), entry('relationship', 'r1')];
  const kept = selectWithinBudget(ranked, {
    budget: 1,
    perTypeCap: 2,
    protectedEntries: [ranked[0], ranked[2]],
    cost: perEntry,
  });
  assert.deepEqual(
    names(kept),
    ['f1', 'r1'],
    'protected entries are not weighed against the budget',
  );

  const one = selectWithinBudget(ranked, { budget: 0, perTypeCap: 2, cost: perEntry });
  assert.deepEqual(names(one), ['f1']);
  assert.deepEqual(selectWithinBudget([], { budget: 5, perTypeCap: 2, cost: perEntry }), []);
});
