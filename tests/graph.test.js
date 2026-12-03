// Tests for the parts of the memory graph that need no canvas: working out
// the nodes and edges, and telling a click from a drag.
//
// Needs the stub loader (see tests/st-stub/register.mjs). The drawing and the
// pointer handling are checked in a real browser, see dev/browser-harness.

import test from 'node:test';
import assert from 'node:assert/strict';
import { host, resetHost } from './st-stub/host.mjs';
import { MODULE_NAME, META_KEY } from '../constants.js';
import { defaultSettings } from '../settings-defaults.js';
import { saveCharacterMemories } from '../longterm.js';
import { saveSessionMemories } from '../session.js';
import { saveCharacterEntityRegistry, saveSessionEntityRegistry } from '../graph-migration.js';
import { buildGraph, isTap } from '../graph.js';

async function setup() {
  resetHost();
  host.extension_settings[MODULE_NAME] = { ...structuredClone(defaultSettings), enabled: true };
  host.chatMetadata[META_KEY] = {};
  saveCharacterMemories('Elara', [
    { id: 'm1', type: 'fact', content: 'Elara grew up near Port Varen.', importance: 2, ts: 1 },
    {
      id: 'm2',
      type: 'fact',
      content: 'Elara works at the old forge.',
      importance: 2,
      ts: 2,
      superseded_by: 'm3',
    },
    {
      id: 'm3',
      type: 'fact',
      content: 'Elara owns the old forge now.',
      importance: 2,
      ts: 3,
      supersedes: ['m2'],
    },
  ]);
  saveCharacterEntityRegistry('Elara', [
    { id: 'e1', name: 'Elara', type: 'character', aliases: [], memory_ids: ['m1', 'm2', 'm3'] },
  ]);
  await saveSessionMemories([
    { id: 's1', type: 'development', content: 'Elara agrees to reforge the blade.', ts: 4 },
  ]);
  await saveSessionEntityRegistry([
    { id: 'se1', name: 'blade', type: 'object', aliases: [], memory_ids: ['s1'] },
  ]);
}

const linked = (edges, a, b) =>
  edges.some((e) => (e.source === a && e.target === b) || (e.source === b && e.target === a));

test('the graph links a session memory to the long-term entity it mentions', async () => {
  await setup();

  const { nodes, edges } = buildGraph('Elara', { showSession: true, showRetired: false });

  assert.deepEqual(nodes.map((n) => n.id).sort(), ['e1', 'm1', 'm3', 's1', 'se1']);
  // Stored, the long-term registry knows nothing about session memory s1.
  assert.ok(linked(edges, 'e1', 's1'));
  assert.ok(linked(edges, 'se1', 's1'));
  assert.ok(linked(edges, 'e1', 'm1'));
});

test('looking at the graph changes nothing that is stored', async () => {
  await setup();
  const before = JSON.stringify([host.extension_settings, host.chatMetadata]);
  const saves = JSON.stringify(host.saves);

  buildGraph('Elara', { showSession: true, showRetired: false });
  buildGraph('Elara', { showSession: true, showRetired: true });
  buildGraph('Elara', { showSession: false, showRetired: false });

  assert.equal(JSON.stringify([host.extension_settings, host.chatMetadata]), before);
  assert.equal(JSON.stringify(host.saves), saves, 'and nothing was saved');
});

test('retired memories and what replaced them appear on request', async () => {
  await setup();

  const { nodes, edges } = buildGraph('Elara', { showSession: false, showRetired: true });

  assert.ok(nodes.some((n) => n.id === 'm2' && n.retired));
  assert.ok(edges.some((e) => e.edgeType === 'supersedes'));
  assert.ok(linked(edges, 'e1', 'm2'), 'a retired memory keeps its link to the entity');
});

test('a press released where it started is a click, further away it is a drag', () => {
  assert.equal(isTap({ x: 100, y: 100 }, { x: 100, y: 100 }), true);
  assert.equal(isTap({ x: 100, y: 100 }, { x: 103, y: 102 }), true);
  assert.equal(isTap({ x: 100, y: 100 }, { x: 110, y: 100 }), false);
  assert.equal(isTap({ x: 100, y: 100 }, { x: 96, y: 96 }), false);
});
