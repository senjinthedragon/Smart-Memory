// Tests for the helpers that match configured model names against what
// Ollama lists, and for when a memory call asks Ollama not to think.
//
// Needs the stub loader (see tests/st-stub/register.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { host, resetHost } from './st-stub/host.mjs';
import { MODULE_NAME } from '../constants.js';
import { defaultSettings } from '../settings-defaults.js';
import { findInstalledModel, looksLikeEmbeddingModel, generateMemoryExtract } from '../generate.js';

const INSTALLED = [
  'gemma4:e4b-it-q4_K_M',
  'grok-rp:latest',
  'hf.co/TrevorJS/gemma-4-26B-A4B-it-uncensored-GGUF:Q4_K_M',
  'nomic-embed-text:latest',
];

test('a model name without a tag is the same model as name:latest', () => {
  // The default embedding model is stored without a tag. Ollama lists it with one.
  assert.equal(findInstalledModel('nomic-embed-text', INSTALLED), 'nomic-embed-text:latest');
  assert.equal(findInstalledModel('nomic-embed-text:latest', INSTALLED), 'nomic-embed-text:latest');
  assert.equal(findInstalledModel('grok-rp', INSTALLED), 'grok-rp:latest');
  assert.equal(findInstalledModel('grok-rp:latest', ['grok-rp']), 'grok-rp');
});

test('a model with another tag, or one that is not installed, is not matched', () => {
  assert.equal(findInstalledModel('gemma4', INSTALLED), null);
  assert.equal(findInstalledModel('gemma4:e4b-it-q4_K_M', INSTALLED), 'gemma4:e4b-it-q4_K_M');
  assert.equal(findInstalledModel('mxbai-embed-large', INSTALLED), null);
  assert.equal(findInstalledModel('', INSTALLED), null);
  assert.equal(findInstalledModel(undefined, INSTALLED), null);
});

test('a registry path with a tag is matched whole', () => {
  const name = 'hf.co/TrevorJS/gemma-4-26B-A4B-it-uncensored-GGUF:Q4_K_M';
  assert.equal(findInstalledModel(name, INSTALLED), name);
  assert.equal(
    findInstalledModel('hf.co/TrevorJS/gemma-4-26B-A4B-it-uncensored-GGUF', INSTALLED),
    null,
  );
});

test('embedding models are told from chat models by name', () => {
  for (const name of [
    'nomic-embed-text:latest',
    'mxbai-embed-large',
    'all-minilm:l6-v2',
    'bge-m3',
    'snowflake-arctic-embed:335m',
    'embeddinggemma:300m',
    'qwen3-embedding:0.6b',
    'paraphrase-multilingual',
  ]) {
    assert.equal(looksLikeEmbeddingModel(name), true, name);
  }
  for (const name of INSTALLED.filter((n) => !n.includes('embed'))) {
    assert.equal(looksLikeEmbeddingModel(name), false, name);
  }
});

// ---- Thinking ----------------------------------------------------------------

/**
 * A pretend Ollama. Records the body of every chat request and says of each
 * model whether it can think.
 */
function pretendOllama(model, { thinks }) {
  const chats = [];
  resetHost();
  host.extension_settings[MODULE_NAME] = {
    ...structuredClone(defaultSettings),
    source: 'ollama',
    ollama_url: 'http://localhost:11434',
    ollama_model: model,
  };
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    if (String(url).endsWith('/api/show')) {
      const capabilities = thinks ? ['completion', 'thinking'] : ['completion'];
      return { ok: true, json: async () => ({ capabilities }) };
    }
    chats.push(body);
    return { ok: true, json: async () => ({ message: { content: 'NONE' } }) };
  };
  return chats;
}

test('by default no memory call lets a reasoning model think', async () => {
  const chats = pretendOllama('thinker-a', { thinks: true });

  await generateMemoryExtract('[MEMORY EXTRACTION TASK]', { task: 'longterm' });
  await generateMemoryExtract('Does this start a new scene?', { task: 'scene', quick: true });

  assert.deepEqual(
    chats.map((body) => body.think),
    [false, false],
  );
});

test('"for extraction only" lets extraction think and keeps quick calls direct', async () => {
  const chats = pretendOllama('thinker-b', { thinks: true });
  host.extension_settings[MODULE_NAME].memory_thinking = 'auto';

  await generateMemoryExtract('[MEMORY EXTRACTION TASK]', { task: 'longterm' });
  await generateMemoryExtract('Does this start a new scene?', { task: 'scene', quick: true });

  // Leaving the field out leaves thinking to the model.
  assert.deepEqual(
    chats.map((body) => 'think' in body),
    [false, true],
  );
  assert.equal(chats[1].think, false);
});

test('"always" never touches thinking, and a model that cannot think is never sent the field', async () => {
  let chats = pretendOllama('thinker-c', { thinks: true });
  host.extension_settings[MODULE_NAME].memory_thinking = 'on';
  await generateMemoryExtract('Does this start a new scene?', { task: 'scene', quick: true });
  assert.equal('think' in chats[0], false);

  chats = pretendOllama('plain-model', { thinks: false });
  await generateMemoryExtract('[MEMORY EXTRACTION TASK]', { task: 'longterm' });
  assert.equal('think' in chats[0], false);
});
