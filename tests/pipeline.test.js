// Tests that drive the real per-turn pipeline in index.js with fake events.
//
// Needs the stub loader (see tests/st-stub/register.mjs). The extension is
// started once, the way SillyTavern starts it, and every test then loads a
// chat and emits the events SillyTavern emits around a reply.
//
// These pin down what a turn does today - which model calls, in which order,
// and what gets stored - so the pipeline can be reorganised without changing
// behaviour by accident.

import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import {
  host,
  resetHost,
  resetChat,
  startExtension,
  settle,
  makeChat,
  trigger,
} from './st-stub/host.mjs';
import { eventSource } from './st-stub/script.js';
import { scriptedModel, tasks } from './st-stub/model.mjs';
import {
  MODULE_NAME,
  META_KEY,
  PROMPT_KEY_SHORT,
  PROMPT_KEY_LONG,
  PROMPT_KEY_SESSION,
  PROMPT_KEY_SCENES,
  PROMPT_KEY_RELATIONSHIPS,
  PROMPT_KEY_UNIFIED,
} from '../constants.js';
import { defaultSettings } from '../settings-defaults.js';
import {
  loadCharacterMemories,
  saveCharacterMemories,
  isReadOnly,
  getReadOnlyStartIndex,
} from '../longterm.js';
import { clearSessionMemories, injectSessionMemories } from '../session.js';
import { SlashCommandParser } from './st-stub/slash-commands/SlashCommandParser.js';
import { state, getChatCharacters } from '../pipeline-state.js';
import { runMemorizeChat, cancelMemorizeChat, isMemorizeRunning } from '../memorize.js';
import { startReadOnly, endReadOnly } from '../read-only.js';
import { keepsMemoriesPerChat, setMemoriesPerChat } from '../character-store.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The extension handles a chat change 100 ms after the event (it debounces
// SillyTavern's bursts). Tests wait this long for that to have happened: with
// a narrow margin a busy machine made a test fail once in a while.
const CHAT_CHANGE_WAIT = 300;

before(async () => {
  resetHost();
  await import('../index.js');
  await startExtension();
});

/**
 * Starts a test from a clean chat with known settings, and lets the extension
 * handle the chat load (it debounces that by 100 ms).
 */
async function openChat(lines, settings = {}, hostOverrides = {}) {
  resetChat(hostOverrides);
  const s = host.extension_settings[MODULE_NAME];
  for (const key of Object.keys(s)) delete s[key];
  Object.assign(s, structuredClone(defaultSettings), {
    enabled: true,
    source: 'main',
    hardware_profile: 'a',
    embedding_enabled: false,
    longterm_triggers_enabled: false,
    consolidation_enabled: false,
    scene_ai_detect: false,
    session_extract_every: 1,
    longterm_extract_every: 1,
    ...settings,
  });
  host.chat = makeChat(lines);
  host.chatMetadata = {};
  await eventSource.emit('CHAT_CHANGED');
  await sleep(CHAT_CHANGE_WAIT);
  await settle();
}

/** Appends a user message and a reply, and emits what SillyTavern emits for it. */
async function playTurn(userText, replyText, { type = 'normal', name = 'Elara' } = {}) {
  host.chat.push({ name: 'User', mes: userText, is_user: true, is_system: false });
  await eventSource.emit('MESSAGE_SENT', host.chat.length - 1);
  await eventSource.emit('GENERATION_STARTED', type, {}, false);
  host.chat.push({ name, mes: replyText, is_user: false, is_system: false });
  await eventSource.emit('MESSAGE_RECEIVED', host.chat.length - 1);
  await eventSource.emit('CHARACTER_MESSAGE_RENDERED', host.chat.length - 1, type);
  await settle();
}

const OPENING = [
  'I need a blade that is light and has good reach.',
  'Elara sets the hammer down. "For the Ashwood? You will want ash-proof steel."',
  'You know the Ashwood?',
  '"I grew up in Port Varen. I watched ships go in from that side. Few came back."',
];

const ANSWERS = {
  session:
    '[scene:2:session] The forge is dim, lit by a single flame.\n' +
    '[revelation:3:session] Elara grew up in Port Varen near the Ashwood.',
  longterm:
    '[fact:2:permanent:entity=Elara/character] Elara grew up near Port Varen on the south coast.\n' +
    '[fact:2:permanent:entity=Elara/character] Elara has a burn scar on her right forearm.',
  relationships: 'Elara -> User: trusting(medium), guarded(low)',
  arcs: '[arc] The user must cross the Ashwood and needs a blade made for it.',
  'state-ledger': '[state:Elara:character] location=the forge | mood=guarded',
  profiles:
    '<character_state>Elara is guarded but helpful.</character_state>\n' +
    '<world_state>The Ashwood is dangerous.</world_state>\n' +
    '<relationship_matrix>Elara -> User: cautious trust.</relationship_matrix>',
  'scene-summary': 'They spoke at the forge about the Ashwood and a blade.',
};

// ---- Solo ------------------------------------------------------------------

test('solo: a turn at the extraction interval runs the tiers in a fixed order', async () => {
  await openChat(OPENING, { state_ledger_enabled: true });
  const calls = scriptedModel(ANSWERS);

  await playTurn('Can you have it ready soon?', '"Two days. Come to the east door."');

  assert.deepEqual(tasks(calls), [
    'session',
    'longterm',
    'relationships',
    'arcs',
    'state-ledger',
    'profiles',
  ]);
  const meta = host.chatMetadata[META_KEY];
  assert.equal(meta.sessionMemories.length, 2);
  assert.equal(loadCharacterMemories('Elara').length, 2);
  assert.equal(meta.storyArcs.length, 1);
  // The reply that was just written can still be swiped away, so the pass
  // stops in front of it.
  assert.equal(meta.lastExtractCutoff, host.chat.length - 1);
  for (const call of calls.slice(0, 2)) {
    assert.ok(!call.prompt.includes('Two days. Come to the east door.'));
    assert.ok(call.prompt.includes('Can you have it ready soon?'));
  }
  // What was stored is in the prompt for the next reply.
  assert.ok(host.prompts.smart_memory_session.value.includes('Port Varen'));
  assert.ok(host.prompts.smart_memory_long.value.includes('burn scar'));
});

test('solo: nothing is extracted before the interval is reached', async () => {
  await openChat(OPENING, { session_extract_every: 3, longterm_extract_every: 3 });
  const calls = scriptedModel(ANSWERS);

  await playTurn('First question.', 'First answer.');
  await playTurn('Second question.', 'Second answer.');
  assert.deepEqual(tasks(calls), []);

  await playTurn('Third question.', 'Third answer.');
  assert.equal(tasks(calls)[0], 'session');
});

test('solo: a swipe is not a new turn', async () => {
  await openChat(OPENING);
  const calls = scriptedModel(ANSWERS);

  host.chat[host.chat.length - 1].mes = '"I know it better than I would like."';
  await eventSource.emit('GENERATION_STARTED', 'swipe', {}, false);
  await eventSource.emit('MESSAGE_RECEIVED', host.chat.length - 1);
  await eventSource.emit('CHARACTER_MESSAGE_RENDERED', host.chat.length - 1, 'swipe');
  await settle();

  assert.deepEqual(tasks(calls), []);
});

test('solo: a prompt-only dry run does not make the next reply get skipped', async () => {
  await openChat(OPENING);
  const calls = scriptedModel(ANSWERS);

  // The Prompt Manager assembling the prompt: a dry run, no reply follows.
  await eventSource.emit('GENERATION_STARTED', 'normal', {}, true);
  // A reply that arrives without its own GENERATION_STARTED in between.
  host.chat.push({ name: 'User', mes: 'And the price?', is_user: true, is_system: false });
  host.chat.push({ name: 'Elara', mes: '"Forty silver."', is_user: false, is_system: false });
  await eventSource.emit('CHARACTER_MESSAGE_RENDERED', host.chat.length - 1, 'normal');
  await settle();

  assert.equal(tasks(calls)[0], 'session');
});

test('solo: replies after deleting messages are still processed', async () => {
  await openChat([...OPENING, 'One more thing.', '"Go on."']);
  const calls = scriptedModel(ANSWERS);

  host.chat.splice(-2, 2);
  await eventSource.emit('MESSAGE_DELETED', host.chat.length);
  await playTurn('Can you have it ready soon?', '"Two days."');

  assert.equal(tasks(calls)[0], 'session');
});

test('solo: deleting messages pulls the extraction position back to the end of the chat', async () => {
  await openChat([...OPENING, 'One more thing.', '"Go on."', 'Never mind.', '"As you wish."']);
  host.chatMetadata[META_KEY] = { ...(host.chatMetadata[META_KEY] ?? {}), lastExtractCutoff: 8 };

  host.chat.splice(-4, 4);
  await eventSource.emit('MESSAGE_DELETED', host.chat.length);

  // Messages written in place of the deleted ones are not behind the position.
  assert.equal(host.chatMetadata[META_KEY].lastExtractCutoff, host.chat.length);
});

test('solo: a scene break summarises the scene that ended and moves the scene start', async () => {
  await openChat(OPENING, { scene_min_messages: 2 });
  const calls = scriptedModel(ANSWERS);

  await playTurn('Lead the way.', '***\n\nThe harbour road was empty when they reached it.');

  assert.equal(tasks(calls)[0], 'scene-summary');
  const summaryPrompt = calls[0].prompt;
  // The scene that ended is the forge conversation, not the exchange that opened the new one.
  assert.ok(summaryPrompt.includes('I grew up in Port Varen'));
  assert.ok(!summaryPrompt.includes('The harbour road was empty'));
  const meta = host.chatMetadata[META_KEY];
  assert.equal(meta.sceneHistory.length, 1);
  assert.equal(meta.sceneStart, OPENING.length);
});

test('solo: with AI scene detection on, every turn asks one yes/no question first', async () => {
  await openChat(OPENING, {
    scene_ai_detect: true,
    session_extract_every: 3,
    longterm_extract_every: 3,
  });
  const calls = scriptedModel({ ...ANSWERS, 'scene-detect': 'NO' });

  await playTurn('Is it sharp?', '"It will be."');

  assert.deepEqual(tasks(calls), ['scene-detect']);
  assert.equal(host.chatMetadata[META_KEY].sceneHistory, undefined);
});

test('solo: switching chats in the middle of a pass stops it before the next tier', async () => {
  await openChat(OPENING);
  const calls = scriptedModel({
    ...ANSWERS,
    longterm: async () => {
      // The user opens a chat with another character while the long-term
      // call is running.
      host.chatId = 'chat-2';
      host.name2 = 'Finn';
      host.chat = makeChat(['Different chat.', 'Different reply.']);
      host.chatMetadata = {};
      await eventSource.emit('CHAT_CHANGED');
      await sleep(CHAT_CHANGE_WAIT);
      return ANSWERS.longterm;
    },
  });

  await playTurn('Can you have it ready soon?', '"Two days."');
  await sleep(CHAT_CHANGE_WAIT);
  await settle();

  // The relationship call belongs to the long-term step that was already
  // running: it is made for the old character and stored with that character.
  assert.deepEqual(tasks(calls), ['session', 'longterm', 'relationships']);
  // Nothing of the old chat's pass was written into the chat that is now open.
  assert.equal(host.chatMetadata[META_KEY]?.storyArcs, undefined);
  assert.equal(host.chatMetadata[META_KEY]?.lastExtractCutoff, undefined);
  // The memories were stored for the character they belong to, and are not
  // in the prompt of the chat that is open now.
  assert.equal(loadCharacterMemories('Elara').length, 2);
  assert.ok(!(host.prompts[PROMPT_KEY_LONG]?.value ?? '').includes('burn scar'));
});

test('solo: in unified mode a scene break rebuilds the single block at once', async () => {
  await openChat(OPENING, {
    scene_min_messages: 2,
    unified_injection: true,
    session_extract_every: 5,
    longterm_extract_every: 5,
  });
  scriptedModel(ANSWERS);

  await playTurn('Lead the way.', '***\n\nThe harbour road was empty when they reached it.');

  // The scene summary is in the unified block, and its own slot is empty, so
  // it is in the prompt once.
  assert.ok(host.prompts[PROMPT_KEY_UNIFIED].value.includes('They spoke at the forge'));
  assert.equal(host.prompts.smart_memory_scenes.value, '');
});

test('unified mode: a panel action that changes one tier is in the block by the next reply', async () => {
  await openChat(OPENING, { unified_injection: true });
  scriptedModel(ANSWERS);
  await playTurn('Can you have it ready soon?', '"Two days. Come to the east door."');
  assert.ok(host.prompts[PROMPT_KEY_UNIFIED].value.includes('The forge is dim'));

  // What "Clear Chat Context" does for the session tier: clear it and call
  // its injector. Nothing rebuilds the block.
  await clearSessionMemories();
  await injectSessionMemories();
  assert.ok(host.prompts[PROMPT_KEY_UNIFIED].value.includes('The forge is dim'), 'stale for now');

  // The next generation starts: the block is rebuilt before the prompt is read.
  await eventSource.emit('GENERATION_STARTED', 'normal', {}, false);

  assert.ok(!host.prompts[PROMPT_KEY_UNIFIED].value.includes('The forge is dim'));
  assert.ok(host.prompts[PROMPT_KEY_UNIFIED].value.includes('burn scar'), 'other tiers stay');
});

// ---- Group -----------------------------------------------------------------

const GROUP = {
  groupId: 'g1',
  groups: [{ id: 'g1', members: ['elara.png', 'finn.png'], disabled_members: [] }],
  characters: [
    { name: 'Elara', avatar: 'elara.png', description: '' },
    { name: 'Finn', avatar: 'finn.png', description: '' },
  ],
};

/** Plays one group round: the user speaks, then each listed member replies. */
async function playRound(userText, replies) {
  host.chat.push({ name: 'User', mes: userText, is_user: true, is_system: false });
  await eventSource.emit('MESSAGE_SENT', host.chat.length - 1);
  await eventSource.emit('GROUP_WRAPPER_STARTED', { type: 'normal' });
  for (const [name, text] of replies) {
    const chId = host.characters.findIndex((c) => c.name === name);
    await eventSource.emit('GROUP_MEMBER_DRAFTED', chId);
    host.name2 = name;
    await eventSource.emit('GENERATION_STARTED', 'normal', {}, false);
    host.chat.push({ name, mes: text, is_user: false, is_system: false });
    await eventSource.emit('MESSAGE_RECEIVED', host.chat.length - 1);
    await eventSource.emit('CHARACTER_MESSAGE_RENDERED', host.chat.length - 1, 'normal');
  }
  await eventSource.emit('GROUP_WRAPPER_FINISHED', { type: 'normal' });
  await settle();
}

test('group: one round extracts session once and long-term once per member who spoke', async () => {
  await openChat(OPENING, {}, GROUP);
  const calls = scriptedModel({
    ...ANSWERS,
    longterm: (prompt) =>
      prompt.includes('ACTIVE CHARACTER FOR THIS MEMORY STORE: Finn')
        ? '[fact:2:permanent:entity=Finn/character] Finn carves wood like his father did.'
        : ANSWERS.longterm,
  });

  await playRound('Tell me about the Ashwood, both of you.', [
    ['Elara', '"Ships went in and did not come back."'],
    ['Finn', '"My father carved the markers along its edge."'],
  ]);
  // Extraction reads up to, not including, the newest reply, so a second
  // round is what brings both members' first replies into the window.
  await playRound('Go on.', [
    ['Elara', '"There is little more to tell."'],
    ['Finn', '"There is plenty more."'],
  ]);

  const all = tasks(calls);
  assert.equal(all.filter((t) => t === 'session').length, 2, 'one session call per round');
  assert.ok(all.filter((t) => t === 'longterm').length >= 2, 'long-term runs per member');
  assert.ok(loadCharacterMemories('Finn').some((m) => m.content.includes('carves wood')));
  assert.ok(loadCharacterMemories('Elara').some((m) => m.content.includes('burn scar')));
  assert.ok(!loadCharacterMemories('Elara').some((m) => m.content.includes('carves wood')));
  // A memory that was injected after a real reply is counted as used, for
  // every member and not only in solo chats.
  assert.ok(loadCharacterMemories('Finn').some((m) => (m.retrieval_count ?? 0) > 0));
  // After the round the slots hold the member the panel shows (the first
  // member until another is selected), not whoever replied last.
  assert.ok(host.prompts[PROMPT_KEY_LONG].value.includes('burn scar'));
  assert.ok(!host.prompts[PROMPT_KEY_LONG].value.includes('carves wood'));
});

test('group: in unified mode each member generates with their own memories, once', async () => {
  await openChat(OPENING, { unified_injection: true }, GROUP);
  scriptedModel({
    ...ANSWERS,
    longterm: (prompt) =>
      prompt.includes('ACTIVE CHARACTER FOR THIS MEMORY STORE: Finn')
        ? '[fact:2:permanent:entity=Finn/character] Finn carves wood like his father did.'
        : ANSWERS.longterm,
  });
  await playRound('Tell me about the Ashwood, both of you.', [
    ['Elara', '"Ships went in and did not come back."'],
    ['Finn', '"My father carved the markers along its edge."'],
  ]);
  await playRound('Go on.', [
    ['Elara', '"There is little more to tell."'],
    ['Finn', '"There is plenty more."'],
  ]);
  // Between rounds the block holds the selected member's memories.
  assert.ok(host.prompts[PROMPT_KEY_UNIFIED].value.includes('burn scar'));

  // Finn is about to generate.
  await eventSource.emit('GROUP_WRAPPER_STARTED', { type: 'normal' });
  await eventSource.emit(
    'GROUP_MEMBER_DRAFTED',
    host.characters.findIndex((c) => c.name === 'Finn'),
  );

  const block = host.prompts[PROMPT_KEY_UNIFIED].value;
  assert.ok(block.includes('carves wood'), "the block holds Finn's memories");
  assert.ok(!block.includes('burn scar'), "and not Elara's");
  assert.equal(host.prompts[PROMPT_KEY_LONG].value, '', 'and they are not in a second slot');
});

// ---- /sm-extract -----------------------------------------------------------

const slashCommand = (name) => SlashCommandParser.commands.find((c) => c.name === name);

test('/sm-extract runs a full pass without waiting for the interval', async () => {
  await openChat(OPENING, { session_extract_every: 5, longterm_extract_every: 5 });
  const calls = scriptedModel(ANSWERS);

  const result = await slashCommand('sm-extract').callback();

  assert.equal(result, 'Memory extraction complete.');
  assert.deepEqual(tasks(calls), ['session', 'longterm', 'relationships', 'arcs', 'profiles']);
  assert.equal(loadCharacterMemories('Elara').length, 2);
  // The automatic pass continues from here instead of reading the same messages again.
  assert.equal(host.chatMetadata[META_KEY].lastExtractCutoff, OPENING.length - 1);
});

test('/sm-extract leaves a tier alone when it is switched off', async () => {
  await openChat(OPENING, { longterm_enabled: false, arcs_enabled: false });
  const calls = scriptedModel(ANSWERS);

  await slashCommand('sm-extract').callback();

  assert.deepEqual(tasks(calls), ['session', 'profiles']);
  assert.equal(loadCharacterMemories('Elara').length, 0);
});

test('/sm-extract in a group chat covers every member', async () => {
  await openChat(
    [
      'Tell me about the Ashwood, both of you.',
      ['Elara', '"Ships went in and did not come back."'],
      ['Finn', '"My father carved the markers along its edge."'],
      'Go on.',
      ['Elara', '"There is little more to tell."'],
    ],
    {},
    GROUP,
  );
  const calls = scriptedModel({
    ...ANSWERS,
    longterm: (prompt) =>
      prompt.includes('ACTIVE CHARACTER FOR THIS MEMORY STORE: Finn')
        ? '[fact:2:permanent:entity=Finn/character] Finn carves wood like his father did.'
        : ANSWERS.longterm,
  });

  await slashCommand('sm-extract').callback();

  assert.equal(tasks(calls).filter((t) => t === 'longterm').length, 2);
  assert.ok(loadCharacterMemories('Finn').some((m) => m.content.includes('carves wood')));
  assert.ok(loadCharacterMemories('Elara').some((m) => m.content.includes('burn scar')));
});

// ---- Memorize Chat ---------------------------------------------------------

/** A long chat of short exchanges: 43 settled messages, which is three chunks. */
function longChat() {
  const lines = [];
  for (let n = 1; n <= 22; n++) {
    lines.push(`Question number ${n} about the forge.`, `"Answer number ${n}," Elara says.`);
  }
  return lines;
}

test('Memorize Chat reads the chat in chunks and writes profiles once at the end', async () => {
  await openChat(longChat(), { compaction_enabled: false });
  const calls = scriptedModel(ANSWERS);

  const result = await runMemorizeChat('Elara', getChatCharacters());

  assert.equal(result, 'completed');
  const all = tasks(calls);
  assert.equal(all.filter((t) => t === 'session').length, 3, 'one session call per chunk');
  assert.equal(all.filter((t) => t === 'longterm').length, 3, 'one long-term call per chunk');
  assert.equal(all.filter((t) => t === 'arcs').length, 3, 'one arc call per chunk');
  assert.equal(all.filter((t) => t === 'profiles').length, 1, 'profiles once, at the end');
  assert.equal(all.at(-1), 'profiles');
  // Every settled message was read exactly once: the chunks do not overlap.
  const sessionPrompts = calls.filter((c) => c.task === 'session').map((c) => c.prompt);
  for (let n = 1; n <= 21; n++) {
    const holders = sessionPrompts.filter((p) => p.includes(`Question number ${n} about`));
    assert.equal(holders.length, 1, `question ${n} is in one chunk`);
  }
  // The automatic pass continues after the last settled message.
  assert.equal(host.chatMetadata[META_KEY].lastExtractCutoff, host.chat.length - 1);
  assert.equal(loadCharacterMemories('Elara').length, 2);
  assert.equal(isMemorizeRunning(), false);
  assert.equal(state.extractionRunning, false);
});

test('Memorize Chat: Cancel stops at once and the interrupted chunk is not counted', async () => {
  await openChat(longChat(), { compaction_enabled: false });
  let sessionCalls = 0;
  const calls = scriptedModel({
    ...ANSWERS,
    session: () => {
      // Cancel arrives while the second chunk's first call is running.
      if (++sessionCalls === 2) cancelMemorizeChat();
      return ANSWERS.session;
    },
  });

  const result = await runMemorizeChat('Elara', getChatCharacters());

  assert.equal(result, 'cancelled');
  assert.equal(tasks(calls).at(-1), 'session', 'no model call after the one that was cancelled');
  // Only the first chunk (20 messages) counts as processed.
  assert.equal(host.chatMetadata[META_KEY].lastExtractCutoff, 20);
  assert.equal(state.extractionRunning, false);
});

test('Memorize Chat: leaving the chat ends the run and leaves the new chat alone', async () => {
  await openChat(longChat(), { compaction_enabled: false });
  const calls = scriptedModel({
    ...ANSWERS,
    longterm: async () => {
      host.chatId = 'chat-2';
      host.name2 = 'Finn';
      host.chat = makeChat(['Different chat.', 'Different reply.']);
      host.chatMetadata = {};
      await eventSource.emit('CHAT_CHANGED');
      await sleep(CHAT_CHANGE_WAIT);
      return ANSWERS.longterm;
    },
  });

  const result = await runMemorizeChat('Elara', getChatCharacters());

  assert.equal(result, 'left');
  assert.ok(!tasks(calls).includes('arcs'), 'no further tier ran');
  assert.equal(host.chatMetadata[META_KEY]?.lastExtractCutoff, undefined);
  assert.equal(host.chatMetadata[META_KEY]?.sceneHistory, undefined);
  assert.ok(!(host.prompts[PROMPT_KEY_LONG]?.value ?? '').includes('burn scar'));
  assert.equal(isMemorizeRunning(), false);
});

test('Memorize Chat in a group extracts long-term memories for every member', async () => {
  await openChat(
    [
      'Tell me about the Ashwood, both of you.',
      ['Elara', '"Ships went in and did not come back."'],
      ['Finn', '"My father carved the markers along its edge."'],
      'Go on.',
      ['Elara', '"There is little more to tell."'],
      ['Finn', '"There is plenty more."'],
    ],
    { compaction_enabled: false },
    GROUP,
  );
  const calls = scriptedModel({
    ...ANSWERS,
    longterm: (prompt) =>
      prompt.includes('ACTIVE CHARACTER FOR THIS MEMORY STORE: Finn')
        ? '[fact:2:permanent:entity=Finn/character] Finn carves wood like his father did.'
        : ANSWERS.longterm,
  });

  const result = await runMemorizeChat('Elara', getChatCharacters());

  assert.equal(result, 'completed');
  assert.equal(tasks(calls).filter((t) => t === 'longterm').length, 2);
  assert.ok(loadCharacterMemories('Finn').some((m) => m.content.includes('carves wood')));
  assert.ok(loadCharacterMemories('Elara').some((m) => m.content.includes('burn scar')));
  // Each member only read their own replies and the user's messages.
  const finnPrompt = calls.find(
    (c) => c.task === 'longterm' && c.prompt.includes('MEMORY STORE: Finn'),
  ).prompt;
  assert.ok(finnPrompt.includes('My father carved the markers'));
  assert.ok(!finnPrompt.includes('Ships went in and did not come back'));
});

// ---- Read-only mode --------------------------------------------------------

test('read-only: turns store nothing, and committing the session reads it into memory', async () => {
  await openChat(OPENING, { compaction_enabled: false });
  const calls = scriptedModel(ANSWERS);

  await startReadOnly();
  await playTurn('Can you have it ready soon?', '"Two days. Come to the east door."');
  await playTurn('And the price?', '"We will talk about that at the east door."');

  assert.deepEqual(tasks(calls), [], 'nothing is extracted while read-only is on');
  assert.equal(loadCharacterMemories('Elara').length, 0);
  assert.equal(getReadOnlyStartIndex(), 4);

  host.popup = () => 1; // Commit
  const outcome = await endReadOnly('Elara', getChatCharacters());

  assert.equal(outcome, 'committed');
  assert.equal(isReadOnly(), false);
  assert.equal(getReadOnlyStartIndex(), null);
  // The session went through the same pass as any other stretch of chat.
  assert.deepEqual(tasks(calls), ['session', 'longterm', 'relationships', 'arcs', 'profiles']);
  // Only the session was read, and the reply the chat ends on was left for
  // the next automatic pass.
  const sessionPrompt = calls.find((c) => c.task === 'session').prompt;
  assert.ok(sessionPrompt.includes('Can you have it ready soon?'));
  assert.ok(sessionPrompt.includes('And the price?'));
  assert.ok(!sessionPrompt.includes('You know the Ashwood?'));
  assert.ok(!sessionPrompt.includes('We will talk about that at the east door'));
  assert.equal(host.chatMetadata[META_KEY].lastExtractCutoff, host.chat.length - 1);
  assert.equal(host.chatMetadata[META_KEY].sessionMemories.length, 2);
  assert.equal(loadCharacterMemories('Elara').length, 2);
  assert.equal(state.extractionRunning, false);
});

test('read-only: a long session is committed in chunks, every message read once', async () => {
  await openChat(OPENING, { compaction_enabled: false });
  await startReadOnly();
  host.chat.push(...makeChat(longChat()));
  const calls = scriptedModel(ANSWERS);

  host.popup = () => 1;
  await endReadOnly('Elara', getChatCharacters());

  const sessionPrompts = calls.filter((c) => c.task === 'session').map((c) => c.prompt);
  assert.equal(sessionPrompts.length, 3);
  for (let n = 1; n <= 21; n++) {
    const holders = sessionPrompts.filter((p) => p.includes(`Question number ${n} about`));
    assert.equal(holders.length, 1, `question ${n} is in one chunk`);
  }
  assert.equal(tasks(calls).filter((t) => t === 'profiles').length, 1, 'profiles once');
  assert.equal(tasks(calls).at(-1), 'profiles');
});

test('read-only: closing the question without an answer leaves read-only on', async () => {
  await openChat(OPENING, { compaction_enabled: false });
  await startReadOnly();
  await playTurn('Can you have it ready soon?', '"Two days. Come to the east door."');
  const calls = scriptedModel(ANSWERS);

  host.popup = () => null; // Escape, or a click outside the dialog
  const outcome = await endReadOnly('Elara', getChatCharacters());

  assert.equal(outcome, 'kept');
  assert.equal(isReadOnly(), true);
  assert.equal(getReadOnlyStartIndex(), 4);
  assert.deepEqual(host.hidden, []);
  assert.ok(host.chat.every((m) => !m.is_system));
  assert.deepEqual(tasks(calls), []);
});

test('read-only: discarding hides the session and extracts nothing', async () => {
  await openChat(OPENING, { compaction_enabled: false });
  await startReadOnly();
  await playTurn('Can you have it ready soon?', '"Two days. Come to the east door."');
  const calls = scriptedModel(ANSWERS);

  host.popup = () => 0; // Discard
  const outcome = await endReadOnly('Elara', getChatCharacters());

  assert.equal(outcome, 'discarded');
  assert.equal(isReadOnly(), false);
  assert.equal(getReadOnlyStartIndex(), null);
  assert.deepEqual(host.hidden, [{ start: 4, end: 5, unhide: false }]);
  assert.deepEqual(tasks(calls), []);
  assert.equal(loadCharacterMemories('Elara').length, 0);
});

test('read-only: Memorize Chat refuses to run and writes nothing', async () => {
  await openChat(longChat(), { compaction_enabled: true });
  await startReadOnly();
  const calls = scriptedModel(ANSWERS);

  const result = await runMemorizeChat('Elara', getChatCharacters());

  assert.equal(result, 'read-only');
  assert.deepEqual(tasks(calls), []);
  const meta = host.chatMetadata[META_KEY];
  assert.equal(meta.lastExtractCutoff, undefined);
  assert.equal(meta.summary, undefined);
  assert.equal(isMemorizeRunning(), false);
  assert.equal(state.extractionRunning, false);
});

test('Fresh Start empties every slot of the prompt, the single block included', async () => {
  await openChat(OPENING, { unified_injection: true, relationships_enabled: true });
  scriptedModel(ANSWERS);
  await playTurn('Can you have it ready soon?', '"Two days. Come to the east door."');
  await eventSource.emit('GENERATION_STARTED', 'normal', {}, false);
  assert.ok(host.prompts[PROMPT_KEY_UNIFIED].value.includes('burn scar'));

  await trigger('#sm_fresh_start_button');

  assert.equal(loadCharacterMemories('Elara').length, 0);
  assert.ok(!(host.prompts[PROMPT_KEY_UNIFIED]?.value ?? '').includes('burn scar'));
  assert.ok(!(host.prompts[PROMPT_KEY_UNIFIED]?.value ?? '').includes('Port Varen'));
  assert.ok(!(host.prompts[PROMPT_KEY_RELATIONSHIPS]?.value ?? '').includes('trusting'));
});

test('Fresh Start and Forget This Chat drop a correction that was queued by the continuity check', async () => {
  const { injectRepair } = await import('../continuity.js');
  for (const button of ['#sm_fresh_start_button', '#sm_clear_chat_context']) {
    await openChat(OPENING);
    injectRepair('Elara has a burn scar, not a tattoo.');
    assert.ok(host.prompts.smart_memory_repair.value.includes('burn scar'));

    await trigger(button);

    assert.equal(host.prompts.smart_memory_repair?.value ?? '', '', button);
    assert.ok(!JSON.stringify(host.chatMetadata[META_KEY]).includes('burn scar'), button);
  }
});

test('read-only: it cannot be switched off while a memory pass is running', async () => {
  await openChat(OPENING, { compaction_enabled: false });
  await startReadOnly();
  await playTurn('Can you have it ready soon?', '"Two days. Come to the east door."');

  state.extractionRunning = true;
  const outcome = await endReadOnly('Elara', getChatCharacters());
  state.extractionRunning = false;

  assert.equal(outcome, 'busy');
  assert.equal(isReadOnly(), true);
  assert.deepEqual(host.popups, [], 'the question is not asked');
});

// ---- Panel buttons ---------------------------------------------------------

/** What the user opening another chat looks like to the extension. */
async function switchChat() {
  host.chatId = 'chat-2';
  host.name2 = 'Finn';
  host.chat = makeChat(['Different chat.', 'Different reply.']);
  host.chatMetadata = {};
  await eventSource.emit('CHAT_CHANGED');
  await sleep(CHAT_CHANGE_WAIT);
}

test('panel: Extract Now stores session memories and puts them in the prompt', async () => {
  await openChat(OPENING);
  const calls = scriptedModel(ANSWERS);

  await trigger('#sm_extract_session_now');

  assert.deepEqual(tasks(calls), ['session']);
  assert.equal(host.chatMetadata[META_KEY].sessionMemories.length, 2);
  assert.ok(host.prompts[PROMPT_KEY_SESSION].value.includes('Port Varen'));
  assert.equal(state.extractionRunning, false);
});

test('panel: a session extraction that ends after a chat switch stores nothing in the new chat', async () => {
  await openChat(OPENING);
  scriptedModel({
    session: async () => {
      await switchChat();
      return ANSWERS.session;
    },
  });

  await trigger('#sm_extract_session_now');

  assert.equal(host.chatMetadata[META_KEY]?.sessionMemories, undefined);
  assert.ok(!(host.prompts[PROMPT_KEY_SESSION]?.value ?? '').includes('Port Varen'));
});

test('panel: a scene summary that arrives after a chat switch is not filed in the new chat', async () => {
  await openChat(OPENING);
  scriptedModel({
    'scene-summary': async () => {
      await switchChat();
      // A pass has started in the chat that is open now.
      state.extractionRunning = true;
      return ANSWERS['scene-summary'];
    },
  });

  await trigger('#sm_extract_scenes_now');

  assert.equal(host.chatMetadata[META_KEY]?.sceneHistory, undefined);
  assert.ok(!(host.prompts[PROMPT_KEY_SCENES]?.value ?? '').includes('at the forge'));
  // The old chat's job did not release the flag the new chat's pass holds.
  assert.equal(state.extractionRunning, true);
  state.extractionRunning = false;
});

test('panel: buttons that extract do nothing while a memory pass is running', async () => {
  await openChat(OPENING);
  const calls = scriptedModel(ANSWERS);

  state.extractionRunning = true;
  await trigger('#sm_extract_session_now');
  await trigger('#sm_extract_now');
  await trigger('#sm_extract_arcs_now');
  await trigger('#sm_extract_scenes_now');
  assert.equal(state.extractionRunning, true, 'the flag still belongs to the pass');
  state.extractionRunning = false;

  assert.deepEqual(tasks(calls), []);
});

test("panel: Extract Now in a group reads the selected member's part of the round", async () => {
  await openChat(
    [
      'Tell me about the Ashwood, both of you.',
      ['Elara', '"Ships went in and did not come back."'],
      ['Finn', '"My father carved the markers along its edge."'],
      'Go on.',
      ['Elara', '"There is little more to tell."'],
    ],
    { relationships_enabled: false },
    GROUP,
  );
  state.selectedGroupCharacter = 'Finn';
  const calls = scriptedModel({
    longterm: '[fact:2:permanent:entity=Finn/character] Finn carves wood like his father did.',
  });

  await trigger('#sm_extract_now');

  assert.deepEqual(tasks(calls), ['longterm']);
  assert.ok(calls[0].prompt.includes('My father carved the markers'));
  assert.ok(!calls[0].prompt.includes('Ships went in and did not come back'));
  assert.ok(loadCharacterMemories('Finn').some((m) => m.content.includes('carves wood')));
  // The new memory is in the prompt straight away, not only after the next pass.
  assert.ok(host.prompts[PROMPT_KEY_LONG].value.includes('carves wood'));
});

test('/sm-summarize: a summary that arrives after a chat switch is not put in the new prompt', async () => {
  await openChat(OPENING, { compaction_enabled: true });
  // The summary call is the only one this command makes.
  scriptedModel({
    other: async () => {
      await switchChat();
      // A summary update has started in the chat that is open now.
      state.compactionRunning = true;
      return 'Elara agreed to forge a blade for the Ashwood.';
    },
  });

  const result = await slashCommand('sm-summarize').callback();

  assert.equal(result, '');
  assert.ok(!(host.prompts[PROMPT_KEY_SHORT]?.value ?? '').includes('agreed to forge'));
  assert.equal(state.compactionRunning, true, "the new chat's flag is left alone");
  state.compactionRunning = false;
});

test('panel: switching a tier off takes it out of the prompt without waiting for a pass', async () => {
  await openChat(OPENING);
  scriptedModel(ANSWERS);
  await trigger('#sm_extract_session_now');
  assert.ok(host.prompts[PROMPT_KEY_SESSION].value.length > 0);

  // What the checkbox handler does, followed by the panel-wide listener.
  host.extension_settings[MODULE_NAME].session_enabled = false;
  await trigger('#smart_memory_settings', 'change input');
  await sleep(500);

  assert.equal(host.prompts[PROMPT_KEY_SESSION].value, '');

  host.extension_settings[MODULE_NAME].session_enabled = true;
  await trigger('#smart_memory_settings', 'change input');
  await sleep(500);

  assert.ok(host.prompts[PROMPT_KEY_SESSION].value.length > 0, 'and back in when switched on');
});

test('panel: the manual extraction buttons do nothing in read-only mode', async () => {
  await openChat(OPENING);
  const calls = scriptedModel(ANSWERS);
  host.chatMetadata[META_KEY] = { ...(host.chatMetadata[META_KEY] ?? {}), freshStart: true };

  for (const button of [
    '#sm_extract_now',
    '#sm_extract_session_now',
    '#sm_extract_scenes_now',
    '#sm_extract_arcs_now',
    '#sm_profiles_regenerate',
  ]) {
    await trigger(button);
  }

  // Read-only promises that nothing from this chat is written to memory.
  assert.deepEqual(tasks(calls), []);
  assert.equal((host.chatMetadata[META_KEY].sessionMemories ?? []).length, 0);
  assert.equal(loadCharacterMemories('Elara').length, 0);
});

test('Memorize Chat: AI scene detection reads the user message with the reply, as live play does', async () => {
  // The transition is written by the user and not echoed in the reply.
  const chat = [
    'Tell me about the forge.',
    '"It has stood here for a century," Elara says.',
    'Who built it?',
    '"My grandmother."',
    'A year passes. I come back in spring.',
    '"You look thinner," Elara says.',
    // The newest exchange can still be swiped and is not read.
    'Is the forge still lit?',
    '"Always."',
  ];
  await openChat(chat, { compaction_enabled: false, scene_ai_detect: true });
  const calls = scriptedModel({ ...ANSWERS, 'scene-detect': 'NO' });

  await runMemorizeChat('Elara', getChatCharacters());

  const asked = calls.filter((c) => c.task === 'scene-detect').map((c) => c.prompt);
  assert.ok(asked.length > 0, 'scene detection ran');
  assert.ok(
    asked.some((p) => p.includes('A year passes') && p.includes('You look thinner')),
    'the user message is part of the question',
  );
});

test('panel: a chat switch while Forget This Chat is saving does not clear the other chat', async () => {
  await openChat(OPENING);
  host.popup = async () => true;
  host.chatMetadata[META_KEY].storyArcs = [{ content: 'An open thread in the first chat.', ts: 1 }];
  const otherMeta = {
    [META_KEY]: {
      storyArcs: [{ content: 'A thread that belongs to the second chat.', ts: 2 }],
      sceneHistory: [{ summary: 'A scene of the second chat.', ts: 2, source_memory_ids: [] }],
    },
  };
  // The user opens another chat while the first save is on its way.
  let switched = false;
  host.onSaveMetadata = async () => {
    if (switched) return;
    switched = true;
    await sleep(0);
    host.chatId = 'chat-2';
    host.chat = makeChat(['Different chat.', 'Different reply.']);
    host.chatMetadata = structuredClone(otherMeta);
    await eventSource.emit('CHAT_CHANGED');
  };

  await trigger('#sm_clear_chat_context');
  host.onSaveMetadata = null;
  await sleep(CHAT_CHANGE_WAIT);

  assert.ok(switched);
  const meta = host.chatMetadata[META_KEY];
  assert.equal(meta.storyArcs?.[0]?.content, 'A thread that belongs to the second chat.');
  assert.equal(meta.sceneHistory?.[0]?.summary, 'A scene of the second chat.');
});

test('read-only: a chat switch while a discard is saving hides nothing in the other chat', async () => {
  await openChat(OPENING, { compaction_enabled: false });
  await startReadOnly();
  await playTurn('Can you have it ready soon?', '"Two days. Come to the east door."');
  // A session memory from the read-only window, so the discard has something
  // to purge and therefore a save to wait for.
  host.chatMetadata[META_KEY].sessionMemories = [
    {
      id: 's1',
      type: 'detail',
      content: 'The east door is used after dark.',
      ts: Date.now() + 1000,
    },
  ];

  host.popup = () => 0; // Discard
  let switched = false;
  host.onSaveMetadata = async () => {
    if (switched) return;
    switched = true;
    await sleep(0);
    host.chatId = 'chat-2';
    host.chat = makeChat(['One.', 'Two.', 'Three.', 'Four.', 'Five.', 'Six.', 'Seven.', 'Eight.']);
    host.chatMetadata = {};
    await eventSource.emit('CHAT_CHANGED');
  };

  const outcome = await endReadOnly('Elara', getChatCharacters());
  host.onSaveMetadata = null;
  await sleep(CHAT_CHANGE_WAIT);

  assert.ok(switched);
  assert.equal(outcome, 'left');
  // The message range belonged to the chat that was left.
  assert.deepEqual(host.hidden, []);
  assert.ok(host.chat.every((m) => !m.is_system));
});

test('solo: a model call that returns while the new chat is still loading writes nothing into it', async () => {
  await openChat(OPENING);
  const calls = scriptedModel({
    ...ANSWERS,
    session: async () => {
      // SillyTavern has put the new chat in place, and the model answers
      // before the chat change handler has run: the event is still to come,
      // and the handler waits another moment after it.
      host.chatId = 'chat-2';
      host.name2 = 'Finn';
      host.chat = makeChat(['Different chat.', 'Different reply.']);
      host.chatMetadata = {};
      return ANSWERS.session;
    },
  });

  await playTurn('Can you have it ready soon?', '"Two days."');
  await settle();
  const written = structuredClone(host.chatMetadata);
  await eventSource.emit('CHAT_CHANGED');
  await sleep(CHAT_CHANGE_WAIT);
  await settle();

  // The session memories of the first chat did not land in the second.
  assert.deepEqual(written[META_KEY]?.sessionMemories ?? [], []);
  assert.equal(written[META_KEY]?.sessionEntities, undefined);
  // The pass stopped there.
  assert.deepEqual(tasks(calls), ['session']);
  // And the new chat can run a pass of its own afterwards.
  assert.equal(state.extractionRunning, false);
});

test('solo: a failed memory call leaves the extraction position, and the next pass reads the messages again', async () => {
  await openChat(OPENING);
  let down = true;
  const calls = scriptedModel({
    ...ANSWERS,
    session: async () => {
      if (down) throw new Error('Ollama responded with 500');
      return ANSWERS.session;
    },
  });

  await playTurn('Can you have it ready soon?', '"Two days. Come to the east door."');
  await settle();
  // Nothing was read, so nothing is marked as read.
  assert.equal(host.chatMetadata[META_KEY]?.lastExtractCutoff, undefined);
  assert.equal(state.extractionRunning, false);

  down = false;
  await playTurn('And the price?', '"Forty silver, as agreed."');
  await settle();

  const sessionPrompts = calls.filter((c) => c.task === 'session').map((c) => c.prompt);
  // The exchange whose pass failed is in the next pass's prompt.
  assert.ok(sessionPrompts.at(-1).includes('Two days. Come to the east door.'));
  assert.ok(host.chatMetadata[META_KEY].lastExtractCutoff > 0);
});

test('/sm-extract reports a failed memory call instead of "complete"', async () => {
  await openChat(OPENING);
  scriptedModel({
    ...ANSWERS,
    longterm: async () => {
      throw new Error('Ollama responded with 500');
    },
  });

  const result = await slashCommand('sm-extract').callback();

  assert.match(result, /failed.*500/);
  assert.equal(host.chatMetadata[META_KEY]?.lastExtractCutoff, undefined);
});

test('Memorize Chat stops at a failed memory call and does not count the chunk as read', async () => {
  await openChat(longChat(), { compaction_enabled: false });
  let sessionCalls = 0;
  const calls = scriptedModel({
    ...ANSWERS,
    session: async () => {
      sessionCalls++;
      // The model goes away during the second chunk.
      if (sessionCalls === 2) throw new Error('Ollama responded with 500');
      return ANSWERS.session;
    },
  });

  await assert.rejects(runMemorizeChat('Elara', getChatCharacters()), /memory call failed.*500/);

  // The run ended there: no third chunk, no scenes, no profiles.
  assert.equal(tasks(calls).filter((t) => t === 'session').length, 2);
  assert.ok(!tasks(calls).includes('profiles'));
  // The first chunk counts as read, the failed one does not.
  const cutoff = host.chatMetadata[META_KEY].lastExtractCutoff;
  assert.ok(cutoff > 0 && cutoff < host.chat.length - 1, `cutoff ${cutoff}`);
  assert.equal(isMemorizeRunning(), false);
  assert.equal(state.extractionRunning, false);
});

// ---- Profiles on chat load ---------------------------------------------------

/**
 * Leaves the chat and comes back to it, the way switching chats in
 * SillyTavern does: the chat and what is stored with it stay as they are.
 */
async function reopenChat() {
  await eventSource.emit('CHAT_CHANGED');
  await sleep(CHAT_CHANGE_WAIT);
  await settle();
}

const profilesOf = (name) => host.chatMetadata[META_KEY].profiles[name];

/** In another chat, Elara's long-term memory gains an entry. */
function learnElsewhere() {
  const memories = loadCharacterMemories('Elara');
  memories.push({
    ...memories[0],
    id: 'elsewhere',
    content: 'Elara sold the forge and went to sea.',
    source_chat_id: 'another-chat',
  });
  saveCharacterMemories('Elara', memories);
}
const HOUR = 60 * 60 * 1000;

test('chat load: a profile older than the threshold is rewritten when the memories changed elsewhere', async () => {
  await openChat(OPENING);
  let model = scriptedModel(ANSWERS);
  await playTurn('Tell me about the scar.', '"A forge accident. Years ago."');
  assert.equal(tasks(model).filter((t) => t === 'profiles').length, 1);

  // The chat is left for two hours, and in another chat Elara learns something.
  profilesOf('Elara').generated_at = Date.now() - 2 * HOUR;
  learnElsewhere();

  model = scriptedModel({
    profiles:
      '<character_state>Elara has left the forge behind.</character_state>\n' +
      '<world_state>The Ashwood is dangerous.</world_state>\n' +
      '<relationship_matrix>Elara -> User: cautious trust.</relationship_matrix>',
  });
  await reopenChat();

  assert.deepEqual(tasks(model), ['profiles']);
  assert.match(model[0].prompt, /sold the forge and went to sea/);
  assert.match(profilesOf('Elara').character_state, /left the forge behind/);
  assert.ok(Date.now() - profilesOf('Elara').generated_at < HOUR, 'the profile is new');
});

test('chat load: an old profile whose memories are unchanged costs no model call', async () => {
  await openChat(OPENING);
  let model = scriptedModel(ANSWERS);
  await playTurn('Tell me about the scar.', '"A forge accident. Years ago."');
  profilesOf('Elara').generated_at = Date.now() - 2 * HOUR;

  model = scriptedModel(ANSWERS);
  await reopenChat();

  assert.deepEqual(tasks(model), []);
});

test('chat load: a profile younger than the threshold is left alone even when the memories changed', async () => {
  await openChat(OPENING);
  let model = scriptedModel(ANSWERS);
  await playTurn('Tell me about the scar.', '"A forge accident. Years ago."');
  learnElsewhere();

  model = scriptedModel(ANSWERS);
  await reopenChat();
  assert.deepEqual(tasks(model), []);

  // With the slider at its lowest and the profile ten minutes old, it is due.
  host.extension_settings[MODULE_NAME].profiles_stale_threshold_minutes = 5;
  profilesOf('Elara').generated_at = Date.now() - 10 * 60 * 1000;
  await reopenChat();
  assert.deepEqual(tasks(model), ['profiles']);
});

test('chat load: a chat without profiles gets none, whatever the character remembers', async () => {
  await openChat(OPENING);
  let model = scriptedModel(ANSWERS);
  await playTurn('Tell me about the scar.', '"A forge accident. Years ago."');
  assert.ok(loadCharacterMemories('Elara').length > 0);

  // A second chat with the same character, opened for the first time.
  host.chatId = 'chat-2';
  host.chat = makeChat(['Good morning.', '"Morning."']);
  host.chatMetadata = {};
  model = scriptedModel(ANSWERS);
  await reopenChat();

  assert.deepEqual(tasks(model), []);
  assert.equal(host.chatMetadata[META_KEY]?.profiles, undefined);
});

test('chat load: profiles are not rewritten in read-only mode', async () => {
  await openChat(OPENING);
  let model = scriptedModel(ANSWERS);
  await playTurn('Tell me about the scar.', '"A forge accident. Years ago."');
  profilesOf('Elara').generated_at = Date.now() - 2 * HOUR;
  learnElsewhere();
  await startReadOnly();

  model = scriptedModel(ANSWERS);
  await reopenChat();

  assert.deepEqual(tasks(model), []);
});

// ---- Separate memories in every chat -------------------------------------------

/** Opens another chat with the same character, the way a narrator card is used. */
async function otherChatSameCharacter() {
  host.chatId = 'chat-2';
  host.chat = makeChat(['A different story begins.', 'Elara has never seen this place.']);
  host.chatMetadata = {};
  await eventSource.emit('CHAT_CHANGED');
  await sleep(CHAT_CHANGE_WAIT);
}

const sharedMemoriesOf = (name) =>
  host.extension_settings[MODULE_NAME].characters?.[name]?.memories;
const ownMemoriesOf = (name) => host.chatMetadata[META_KEY]?.characters?.[name]?.memories;

test('per chat: a turn stores what the character learns in the chat, not in the shared store', async () => {
  await openChat(OPENING);
  setMemoriesPerChat('Elara', true);
  scriptedModel(ANSWERS);

  await playTurn('Can you have it ready soon?', '"Two days. Come to the east door."');

  assert.equal(ownMemoriesOf('Elara').length, 2);
  assert.deepEqual(sharedMemoriesOf('Elara') ?? [], []);
  assert.ok(host.prompts[PROMPT_KEY_LONG].value.includes('Port Varen'));
  assert.ok(host.chatMetadata[META_KEY].characters.Elara.relationship_history['Elara→User']);

  await otherChatSameCharacter();

  assert.deepEqual(loadCharacterMemories('Elara'), []);
  assert.ok(!(host.prompts[PROMPT_KEY_LONG]?.value ?? '').includes('Port Varen'));
});

test('per chat: an extraction that ends in another chat with the same character stores nothing there', async () => {
  await openChat(OPENING);
  setMemoriesPerChat('Elara', true);
  scriptedModel({
    ...ANSWERS,
    longterm: async () => {
      await otherChatSameCharacter();
      return ANSWERS.longterm;
    },
  });

  await playTurn('Can you have it ready soon?', '"Two days. Come to the east door."');

  assert.equal(host.chatId, 'chat-2');
  assert.deepEqual(
    loadCharacterMemories('Elara'),
    [],
    'the other story got none of these memories',
  );
  assert.deepEqual(sharedMemoriesOf('Elara') ?? [], []);
  assert.ok(!(host.prompts[PROMPT_KEY_LONG]?.value ?? '').includes('Port Varen'));
});

test('shared: an extraction that ends after a chat switch is still stored for the character', async () => {
  await openChat(OPENING);
  scriptedModel({
    ...ANSWERS,
    longterm: async () => {
      await otherChatSameCharacter();
      return ANSWERS.longterm;
    },
  });

  await playTurn('Can you have it ready soon?', '"Two days. Come to the east door."');

  assert.equal(loadCharacterMemories('Elara').length, 2);
});

test('panel: the per-chat switch gives the chat its own memories and takes the rest out of the prompt', async () => {
  await openChat(OPENING);
  scriptedModel(ANSWERS);
  await playTurn('Can you have it ready soon?', '"Two days. Come to the east door."');
  learnElsewhere();
  assert.equal(loadCharacterMemories('Elara').length, 3);

  // The fake checkbox reads as checked.
  await trigger('#sm_per_chat_memories', 'change');

  assert.equal(keepsMemoriesPerChat('Elara'), true);
  const contents = loadCharacterMemories('Elara').map((m) => m.content);
  assert.equal(contents.length, 2, 'the two memories learned in this chat');
  assert.ok(!contents.some((text) => text.includes('went to sea')));
  assert.equal(sharedMemoriesOf('Elara').length, 3, 'the shared store keeps everything');
  assert.ok(host.prompts[PROMPT_KEY_LONG].value.includes('Port Varen'));

  setMemoriesPerChat('Elara', false);
  assert.equal(loadCharacterMemories('Elara').length, 3);
});

test('panel: the per-chat switch is refused while a memory pass is running', async () => {
  await openChat(OPENING);
  let duringPass;
  scriptedModel({
    ...ANSWERS,
    longterm: async () => {
      await trigger('#sm_per_chat_memories', 'change');
      duringPass = keepsMemoriesPerChat('Elara');
      return ANSWERS.longterm;
    },
  });

  await playTurn('Can you have it ready soon?', '"Two days. Come to the east door."');

  assert.equal(duringPass, false);
  assert.equal(
    sharedMemoriesOf('Elara').length,
    2,
    'the pass finished into the store it started with',
  );
});

test('per chat, group: one member keeps their memories in the chat, the other in the shared store', async () => {
  await openChat(OPENING, {}, GROUP);
  setMemoriesPerChat('Finn', true);
  scriptedModel({
    ...ANSWERS,
    longterm: (prompt) =>
      prompt.includes('ACTIVE CHARACTER FOR THIS MEMORY STORE: Finn')
        ? '[fact:2:permanent:entity=Finn/character] Finn carves wood like his father did.'
        : ANSWERS.longterm,
  });

  await playRound('Tell me about the Ashwood, both of you.', [
    ['Elara', '"Ships went in and did not come back."'],
    ['Finn', '"My father carved the markers along its edge."'],
  ]);
  await playRound('Go on.', [
    ['Elara', '"There is little more to tell."'],
    ['Finn', '"There is plenty more."'],
  ]);

  assert.ok(ownMemoriesOf('Finn').some((m) => m.content.includes('carves wood')));
  assert.deepEqual(sharedMemoriesOf('Finn') ?? [], []);
  assert.ok(sharedMemoriesOf('Elara').some((m) => m.content.includes('burn scar')));
  assert.equal(ownMemoriesOf('Elara'), undefined, 'Elara has no store in the chat');

  // Another chat of the same group: Finn starts empty, Elara remembers.
  host.chatId = 'group-chat-2';
  host.chat = makeChat(['A new evening.', 'Elara nods.']);
  host.chatMetadata = {};
  await eventSource.emit('CHAT_CHANGED');
  await sleep(CHAT_CHANGE_WAIT);

  assert.deepEqual(loadCharacterMemories('Finn'), []);
  assert.ok(loadCharacterMemories('Elara').some((m) => m.content.includes('burn scar')));
});
