// Tests for what the panel writes into the page.
//
// Needs the stub loader (see tests/st-stub/register.mjs). There is no DOM:
// the fake jQuery keeps the markup strings the extension builds, which is
// enough to check what would have been inserted.

import test from 'node:test';
import assert from 'node:assert/strict';
import { host, resetHost, builtHtml } from './st-stub/host.mjs';
import { MODULE_NAME, META_KEY } from '../constants.js';
import { defaultSettings } from '../settings-defaults.js';
import { saveSessionEntityRegistry } from '../graph-migration.js';
import { updateEntityPanel } from '../ui-entities.js';
import { updateSessionUI, updateLongTermUI } from '../ui-memories.js';
import { escapeHtml, importanceLevel, getGroupMembers } from '../ui.js';
import { getChatCharacters } from '../pipeline-state.js';

const PAYLOAD = '"><img src=x onerror=alert(1)>';

function setup() {
  resetHost();
  host.extension_settings[MODULE_NAME] = { ...structuredClone(defaultSettings), enabled: true };
  host.chatMetadata[META_KEY] = {};
}

test('escapeHtml neutralises markup and quotes, and copes with non-strings', () => {
  assert.equal(escapeHtml(PAYLOAD), '&quot;&gt;&lt;img src=x onerror=alert(1)&gt;');
  assert.equal(escapeHtml("it's & more"), 'it&#39;s &amp; more');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
  assert.equal(escapeHtml(3), '3');
});

test('importanceLevel is always a whole number from 1 to 3', () => {
  assert.equal(importanceLevel({ importance: 2 }), 2);
  assert.equal(importanceLevel({ importance: -5 }), 1);
  assert.equal(importanceLevel({ importance: 99 }), 3);
  assert.equal(importanceLevel({ importance: '3' }), 3);
  assert.equal(importanceLevel({ importance: 'high' }), 1);
  assert.equal(importanceLevel({}), 1);
});

test('a session memory from a crafted chat file cannot put markup on the page', () => {
  setup();
  // Session memories are part of the chat file. Nothing guarantees that an
  // imported file holds what the parsers would have written.
  host.chatMetadata[META_KEY].sessionMemories = [
    {
      id: PAYLOAD,
      type: PAYLOAD,
      content: 'Elara grew up in Port Varen.',
      importance: -5,
      expiration: PAYLOAD,
      superseded_by: PAYLOAD,
      source_messages: [[PAYLOAD, PAYLOAD]],
      ts: 1,
    },
  ];

  assert.doesNotThrow(() => updateSessionUI());

  const html = builtHtml().join('\n');
  assert.ok(html.includes('sm_memory_item'), 'the row was built');
  assert.ok(!html.includes('<img'), 'no markup from stored values');
  assert.ok(!html.includes('onerror=alert(1)>'));
  assert.ok(!html.includes('sm_jump_source'), 'a source range that is not numbers gets no button');
});

test('a long-term memory with hostile fields is rendered as text', () => {
  setup();
  host.extension_settings[MODULE_NAME].characters = {
    Elara: {
      memories: [
        {
          id: PAYLOAD,
          type: PAYLOAD,
          content: 'Elara has a burn scar.',
          importance: 7,
          expiration: PAYLOAD,
          ts: 1,
        },
      ],
    },
  };

  assert.doesNotThrow(() => updateLongTermUI('Elara'));

  const html = builtHtml().join('\n');
  assert.ok(html.includes('sm_memory_item'));
  assert.ok(!html.includes('<img'));
  assert.ok(html.includes('sm_importance_3'), 'importance is clamped');
});

test('a session entity with a hostile id or type is rendered as text', async () => {
  setup();
  await saveSessionEntityRegistry([
    { id: PAYLOAD, name: 'Mira', type: PAYLOAD, aliases: [], memory_ids: [], last_seen: 1 },
  ]);

  assert.doesNotThrow(() => updateEntityPanel(null));

  const html = builtHtml().join('\n');
  assert.ok(html.includes('sm_entity_row'));
  assert.ok(!html.includes('<img'));
});

test('group members are found when the selected group id is a number', () => {
  resetHost();
  // SillyTavern stores a group's id as a string. The selected id reaches an
  // extension as a number in some paths, and SillyTavern itself compares the
  // two loosely.
  host.characters = [
    { name: 'Elara', avatar: 'elara.png' },
    { name: 'Finn', avatar: 'finn.png' },
  ];
  host.groups = [{ id: '1733150000000', members: ['elara.png', 'finn.png'] }];
  host.groupId = 1733150000000;

  assert.deepEqual(getGroupMembers(), ['Elara', 'Finn']);
  assert.deepEqual(getChatCharacters(), ['Elara', 'Finn']);
});
